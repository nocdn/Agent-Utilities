import Foundation

/// Temporary SSH sessions for agents (open_ssh_session). Each session has its own host key, accepts one client key, ends
/// by itself, and exists only while it's open: macOS's Remote Login stays off and nothing listens on the network.
///
/// For every connection the server asks for (`ssh_connect`), the Mac dials out to it (Tunnel) and starts macOS's own
/// `sshd` for just that connection, as the user. Whatever is asked of it goes through ssh-guard (Guard/), which refuses
/// dangerous commands and puts the rest in a sandbox.
@MainActor
final class RemoteShell: ObservableObject {
  static let shared = RemoteShell()
  nonisolated static let commands = ["ssh_open", "ssh_authorize", "ssh_extend", "ssh_close"]
  private static let root = LocalSetup.support.appendingPathComponent("ssh")
  private static let log = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/Agent Utilities/ssh.log")

  struct Session {
    let id: String
    let folder: URL
    let hostKey: String
    var publicKey: String?
    var expires: Date
    var tunnels: [Tunnel] = []
    var brew: BrewBroker?
  }

  @Published private(set) var sessions: [Session] = []
  /// Tells the server about sessions that ended here.
  var onChange: () -> Void = {}
  private var timer: Timer?
  /// Keeps the Mac from falling asleep by itself while an agent works on it.
  private var awake: NSObjectProtocol?
  private var lastSnapshot = Date.distantPast
  private let network: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 24 * 3600
    return URLSession(configuration: configuration)
  }()

  /// Clears what a crash may have left behind.
  func start() {
    let left = (try? FileManager.default.contentsOfDirectory(at: Self.root, includingPropertiesForKeys: nil)) ?? []
    Task.detached { for folder in left { Self.clean(folder) } }
  }

  static var enabled: Bool { UserDefaults.standard.bool(forKey: "sshEnabled") }

  /// "until 16:40", or "(2) until 16:40" with more than one session. Nil when none is open.
  var summary: String? {
    guard let last = sessions.map(\.expires).max() else { return nil }
    let time = "until " + last.formatted(date: .omitted, time: .shortened)
    return sessions.count == 1 ? time : "(\(sessions.count)) \(time)"
  }

  func report() -> Object { ["enabled": Self.enabled, "open_sessions": sessions.count] }

  /// For the server, which forgets its sessions when it restarts.
  func openSessions() -> [Object] {
    sessions.map {
      [
        "session": $0.id, "user": NSUserName(), "host_key": $0.hostKey, "public_key": $0.publicKey ?? "",
        "expires_at_ms": Int($0.expires.timeIntervalSince1970 * 1000),
      ]
    }
  }

  // MARK: Commands from the server

  func run(_ command: String, _ params: Object) async throws -> Object {
    guard UserDefaults.standard.bool(forKey: "setup") else {
      throw AppFailure(
        "Agent Utilities on the Mac hasn't been set up yet. Ask the user to open it and grant its permissions.",
        code: "permission_needed")
    }
    guard Self.enabled else {
      throw AppFailure(
        "SSH sessions are turned off. The user can turn on \"Allow SSH sessions\" in Agent Utilities' settings on the Mac.",
        code: "feature_disabled")
    }
    guard let id = params["session"] as? String, id.range(of: #"^[\w-]{32}$"#, options: .regularExpression) != nil else {
      throw AppFailure("Invalid session.", code: "invalid")
    }
    if command == "ssh_open" { return try await open(id, seconds: try Self.seconds(params)) }
    guard let index = sessions.firstIndex(where: { $0.id == id }) else {
      if command == "ssh_close" { return [:] }
      throw AppFailure("That SSH session has ended.", code: "not_found")
    }
    switch command {
    case "ssh_authorize":
      guard let key = params["public_key"] as? String,
        key.range(of: #"^ssh-ed25519 [A-Za-z0-9+/]{68}$"#, options: .regularExpression) != nil
      else { throw AppFailure("Invalid key.", code: "invalid") }
      guard sessions[index].publicKey == nil || sessions[index].publicKey == key else {
        throw AppFailure("This session is already paired with another computer.", code: "conflict")
      }
      try Data((key + "\n").utf8).write(to: sessions[index].folder.appendingPathComponent("authorized_keys"))
      sessions[index].publicKey = key
    case "ssh_extend":
      let seconds = try Self.seconds(params)
      sessions[index].expires = Date() + seconds
      note("session \(id.prefix(8)) extended by \(Int(seconds / 60)) min")
    case "ssh_close": end(id, why: "closed by the agent")
    default: throw AppFailure("Unknown command \(command).", code: "unknown_command")
    }
    return [:]
  }

  private static func seconds(_ params: Object) throws -> TimeInterval {
    guard let seconds = (params["seconds"] as? NSNumber)?.doubleValue, (60...86_400).contains(seconds) else {
      throw AppFailure("Invalid session length.", code: "invalid")
    }
    return seconds
  }

  private func open(_ id: String, seconds: TimeInterval) async throws -> Object {
    let folder = Self.root.appendingPathComponent(String(id.prefix(12)))
    let snapshot = lastSnapshot.timeIntervalSinceNow < -3600
    if snapshot { lastSnapshot = Date() }
    let log = Self.log
    let hostKey = try await Task.detached {
      // A way back, should something go wrong: an APFS snapshot, which macOS removes again after a day.
      if snapshot { Task.detached { try? Self.launch("/usr/bin/tmutil", ["localsnapshot"]) } }
      do { return try Self.prepare(folder, id: id, log: log) } catch {
        try? FileManager.default.removeItem(at: folder)
        throw error
      }
    }.value
    // Switched off, or asked twice, in the meantime.
    guard Self.enabled, !sessions.contains(where: { $0.id == id }) else {
      throw AppFailure("The session couldn't be opened. Try again.", code: "conflict")
    }
    let broker = BrewBroker(path: Self.brokerPath(id))
    sessions.append(Session(id: id, folder: folder, hostKey: hostKey, expires: Date() + seconds, brew: broker))
    note("session \(id.prefix(8)) opened for \(Int(seconds / 60)) min")
    changed()
    return ["user": NSUserName(), "host_key": hostKey]
  }

  /// Makes the session's folder: keys, sshd's settings, and the guard's. Returns the host's public key.
  private nonisolated static func prepare(_ folder: URL, id: String, log: URL) throws -> String {
    let files = FileManager.default
    let path = folder.path
    guard let guardTool = Bundle.main.url(forAuxiliaryExecutable: "ssh-guard")?.path else {
      throw AppFailure("Agent Utilities is damaged: ssh-guard is missing. Ask the user to install it again.")
    }
    try files.createDirectory(
      at: folder.appendingPathComponent("running"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path)
    try files.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
    if let size = try? files.attributesOfItem(atPath: log.path)[.size] as? Int, size > 5_000_000 {
      try? files.removeItem(atPath: log.path + ".1")
      try? files.moveItem(atPath: log.path, toPath: log.path + ".1")
    }

    try launch("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", path + "/host_key"])
    let hostKey = try String(contentsOfFile: path + "/host_key.pub", encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    try Data().write(to: folder.appendingPathComponent("authorized_keys"))

    let shell = getpwuid(getuid()).map { String(cString: $0.pointee.pw_shell) } ?? "/bin/zsh"
    let settings = [
      "id": id, "home": files.homeDirectoryForCurrentUser.path, "user": NSUserName(), "shell": shell,
      "path": terminalPath(shell), "log": log.path, "broker": brokerPath(id),
    ]
    try JSONSerialization.data(withJSONObject: settings).write(to: folder.appendingPathComponent("session.json"))
    try launch(guardTool, ["prepare", path])

    let quote = { (text: String) in "'" + text.replacingOccurrences(of: "'", with: #"'\''"#) + "'" }
    try Data(
      """
      HostKey "\(path)/host_key"
      AuthorizedKeysFile "\(path)/authorized_keys"
      PidFile none
      StrictModes no
      UsePAM no
      PubkeyAuthentication yes
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      AllowUsers \(NSUserName())
      PrintMotd no
      PrintLastLog no
      AllowAgentForwarding no
      X11Forwarding no
      PermitTunnel no
      GatewayPorts no
      AllowTcpForwarding local
      AllowStreamLocalForwarding no
      MaxSessions 64
      ClientAliveInterval 20
      ClientAliveCountMax 4
      Subsystem sftp /usr/libexec/sftp-server
      ForceCommand \(quote(guardTool)) session \(quote(path))

      """.utf8
    ).write(to: folder.appendingPathComponent("sshd_config"))
    return hostKey
  }

  /// Short enough for a socket's address, and outside the folders sessions may not write to.
  private nonisolated static func brokerPath(_ id: String) -> String {
    var folder = [CChar](repeating: 0, count: Int(PATH_MAX))
    let temporary = confstr(_CS_DARWIN_USER_TEMP_DIR, &folder, folder.count) > 0 ? String(cString: folder) : "/private/tmp/"
    return temporary + "au-brew-\(id.prefix(12)).sock"
  }

  /// PATH as in the user's own terminal, so agents find the same tools. Their shell's settings build it.
  private nonisolated static func terminalPath(_ shell: String) -> String {
    let standard = "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    let mark = "__agent_utilities_path__"
    // printenv works in every shell, fish included.
    guard
      let output = try? launch(shell, ["-l", "-i", "-c", "echo \(mark); /usr/bin/printenv PATH"], timeout: 8),
      let found = output.components(separatedBy: mark).last?.split(whereSeparator: \.isNewline).first.map(String.init),
      found.contains("/usr/bin")
    else { return standard }
    return found
  }

  @discardableResult
  private nonisolated static func launch(_ tool: String, _ arguments: [String], timeout: TimeInterval = 15) throws -> String {
    let process = Process(), output = Pipe()
    process.executableURL = URL(fileURLWithPath: tool)
    process.arguments = arguments
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
    try process.run()
    let stop = DispatchWorkItem {
      process.terminate()
      // An interactive shell ignores SIGTERM.
      DispatchQueue.global().asyncAfter(deadline: .now() + 1) { if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: stop)
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    stop.cancel()
    guard process.terminationStatus == 0 else {
      throw AppFailure("\((tool as NSString).lastPathComponent) failed (\(process.terminationStatus)).")
    }
    return String(decoding: data, as: UTF8.self)
  }

  // MARK: Connections

  /// The server has an agent's connection waiting under `channel`.
  func connect(_ message: Object, server: URL, token: String) {
    guard Self.enabled, let channel = message["channel"] as? String, let id = message["session"] as? String,
      let index = sessions.firstIndex(where: { $0.id == id }), sessions[index].expires > Date(),
      sessions[index].tunnels.count < 40,
      var url = URLComponents(url: server.appendingPathComponent("device/ssh"), resolvingAgainstBaseURL: false)
    else { return }
    url.queryItems = [URLQueryItem(name: "channel", value: channel)]
    guard let endpoint = url.url else { return }
    var request = URLRequest(url: endpoint)
    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    let tunnel = Tunnel(network.webSocketTask(with: request), folder: sessions[index].folder)
    sessions[index].tunnels.append(tunnel)
    tunnel.start { [weak self, weak tunnel] in
      Task { @MainActor in
        guard let self, let index = self.sessions.firstIndex(where: { $0.id == id }) else { return }
        self.sessions[index].tunnels.removeAll { $0 === tunnel }
      }
    }
  }

  // MARK: Ending

  /// Ends every session and stops what was started in them: from the menu, the switch, or when the app quits.
  func endAll(why: String, waiting: Bool = false) {
    for session in sessions { end(session.id, why: why, waiting: waiting) }
  }

  private func end(_ id: String, why: String, waiting: Bool = false) {
    guard let index = sessions.firstIndex(where: { $0.id == id }) else { return }
    let session = sessions.remove(at: index)
    for tunnel in session.tunnels { tunnel.stop() }
    session.brew?.stop()
    note("session \(id.prefix(8)) \(why)")
    if waiting { Self.clean(session.folder) } else { Task.detached { Self.clean(session.folder) } }
    changed()
  }

  private func changed() {
    if sessions.isEmpty {
      timer?.invalidate()
      timer = nil
      awake.map(ProcessInfo.processInfo.endActivity)
      awake = nil
    } else if timer == nil {
      timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
        Task { @MainActor in
          let shell = RemoteShell.shared
          for session in shell.sessions where session.expires <= Date() { shell.end(session.id, why: "ended: time is up") }
        }
      }
      awake = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled], reason: "An agent's SSH session is open")
    }
    onChange()
  }

  private func note(_ text: String) {
    let line = "\(Date().ISO8601Format()) \(text)\n"
    guard let file = fopen(Self.log.path, "a") else { return }
    fputs(line, file)
    fclose(file)
  }

  /// Stops whatever a session started that's still running, and deletes its folder.
  private nonisolated static func clean(_ folder: URL) {
    for (signal, pause) in [(SIGTERM, 2.0), (SIGKILL, 0.3)] {
      var left = SessionProcesses.find(folder)
      guard !left.isEmpty else { break }
      for process in left { kill(process, signal) }
      let deadline = Date() + pause
      while !left.isEmpty, Date() < deadline {
        usleep(50_000)
        left = left.filter { kill($0, 0) == 0 }
      }
    }
    try? FileManager.default.removeItem(at: folder)
  }
}

/// Finds what runs in a session, also when it was left running in the background.
enum SessionProcesses {
  static func find(_ folder: URL) -> [pid_t] {
    // ssh-guard leaves the process session (getsid) of each command in running/.
    let running = folder.appendingPathComponent("running")
    var started: [pid_t: Date] = [:]
    for name in (try? FileManager.default.contentsOfDirectory(atPath: running.path)) ?? [] {
      guard let id = pid_t(name), id > 1 else { continue }
      let made = try? FileManager.default.attributesOfItem(atPath: running.appendingPathComponent(name).path)[.creationDate] as? Date
      // A leader younger than the note means macOS gave the number to something else since.
      if let leader = startTime(id), let made, leader > made + 1 { continue }
      started[id] = made ?? .distantPast
    }
    var pids = [pid_t](repeating: 0, count: 16_384)
    let count = Int(proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size)))
    let mark = Array("AGENT_UTILITIES_SESSION=\(folder.path)\0".utf8)
    return pids.prefix(max(count, 0)).filter { pid in
      guard pid > 1, pid != getpid() else { return false }
      let session = getsid(pid)
      // Everything in a command's session started after ssh-guard noted it.
      if session > 1, let noted = started[session], let start = startTime(pid), start >= noted - 1 { return true }
      // Programs that detach fully (tmux, some servers) still have the session in their environment.
      return environment(pid, contains: mark)
    }
  }

  private static func startTime(_ pid: pid_t) -> Date? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return Date(timeIntervalSince1970: Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000)
  }

  private static func environment(_ pid: pid_t, contains mark: [UInt8]) -> Bool {
    var name = [CTL_KERN, KERN_PROCARGS2, pid], size = 0
    guard sysctl(&name, 3, nil, &size, nil, 0) == 0, size > 0 else { return false }
    var data = [UInt8](repeating: 0, count: size)
    guard sysctl(&name, 3, &data, &size, nil, 0) == 0, size > mark.count else { return false }
    return data.prefix(size).withUnsafeBytes { data in
      mark.withUnsafeBytes { memmem(data.baseAddress!, data.count, $0.baseAddress!, $0.count) != nil }
    }
  }
}

/// One SSH connection: a WebSocket to the server on one side, an `sshd` of its own on the other.
///
/// Both ends of the WebSocket keep at most `window` bytes on the way, so a big copy can't pile up in the server:
/// `ack:<total received>` text frames say how much has arrived.
final class Tunnel: @unchecked Sendable {
  private static let window = 4 * 1024 * 1024
  private static let ackEvery = 256 * 1024
  private let socket: URLSessionWebSocketTask
  private let folder: URL
  private let writer = DispatchQueue(label: "org.bartoszbak.agent-utilities.ssh.write")
  private let state = NSCondition()
  private var sshd: Process?
  /// Our end of the connection to sshd; -1 once closed.
  private var pipe: Int32 = -1
  private var sent = 0
  private var acknowledged = 0
  private var unsent = 0
  private var stopped = false
  private var whenDone: () -> Void = {}

  init(_ socket: URLSessionWebSocketTask, folder: URL) {
    self.socket = socket
    self.folder = folder
    socket.maximumMessageSize = 16 * 1024 * 1024
  }

  func start(whenDone: @escaping () -> Void) {
    self.whenDone = whenDone
    do {
      let (ours, theirs) = try Self.loopbackPair()
      pipe = ours
      let process = Process()
      process.executableURL = URL(fileURLWithPath: "/usr/sbin/sshd")
      process.arguments = ["-i", "-e", "-f", folder.path + "/sshd_config"]
      let connection = FileHandle(fileDescriptor: theirs, closeOnDealloc: true)
      process.standardInput = connection
      process.standardOutput = connection
      let log = folder.path + "/sshd.log"
      FileManager.default.createFile(atPath: log, contents: nil)
      process.standardError = FileHandle(forWritingAtPath: log) ?? FileHandle.nullDevice
      try process.run()
      // Only sshd holds its end now, so that its exit ends the connection.
      try? connection.close()
      sshd = process
    } catch {
      stop()
      return
    }
    socket.resume()
    receive()
    Thread.detachNewThread { [self] in read() }
  }

  /// sshd's output, to the server.
  private func read() {
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
      state.lock()
      while sent - acknowledged >= Self.window, !stopped { state.wait() }
      let over = stopped, pipe = pipe
      state.unlock()
      guard !over else { return }
      let count = Darwin.read(pipe, &buffer, buffer.count)
      if count < 0, errno == EINTR { continue }
      guard count > 0 else { break }
      state.withLock {
        sent += count
        unsent += 1
      }
      socket.send(.data(Data(buffer.prefix(count)))) { [self] error in
        state.lock()
        unsent -= 1
        state.broadcast()
        state.unlock()
        if error != nil { stop() }
      }
    }
    // sshd is done. Its last words go out before the socket closes.
    state.lock()
    let deadline = Date() + 30
    while unsent > 0, !stopped, state.wait(until: deadline) {}
    state.unlock()
    stop()
  }

  /// What the server sends, to sshd. Never waits for sshd here: the acknowledgements come the same way.
  private func receive() {
    var received = 0, acknowledgedBack = 0
    func next() {
      socket.receive { [self] result in
        switch result {
        case .success(.data(let data)):
          writer.async { [self] in
            guard write(data) else { return stop() }
            received += data.count
            if received - acknowledgedBack >= Self.ackEvery {
              acknowledgedBack = received
              socket.send(.string("ack:\(received)")) { _ in }
            }
          }
          next()
        case .success(.string(let text)):
          if text.hasPrefix("ack:"), let total = Int(text.dropFirst(4)) {
            state.lock()
            acknowledged = max(acknowledged, total)
            state.broadcast()
            state.unlock()
          }
          next()
        case .success: next()
        case .failure: stop()
        }
      }
    }
    next()
  }

  private func write(_ data: Data) -> Bool {
    data.withUnsafeBytes { bytes in
      var done = 0
      while done < bytes.count {
        let pipe = state.withLock { stopped ? -1 : self.pipe }
        guard pipe >= 0 else { return false }
        let count = Darwin.write(pipe, bytes.baseAddress! + done, bytes.count - done)
        if count < 0, errno == EINTR { continue }
        guard count > 0 else { return false }
        done += count
      }
      return true
    }
  }

  func stop() {
    state.lock()
    guard !stopped else { return state.unlock() }
    stopped = true
    let pipe = pipe, process = sshd
    state.broadcast()
    state.unlock()
    socket.cancel(with: .normalClosure, reason: nil)
    if pipe >= 0 {
      // Wakes a waiting read or write; the number itself is given back once neither can still be using it.
      shutdown(pipe, SHUT_RDWR)
      DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
        close(pipe)
        if let process, process.isRunning { process.terminate() }
      }
    }
    whenDone()
  }

  /// A connected pair of local sockets. sshd wants a real network address on its connection, which a pipe or
  /// socketpair doesn't have. The port is open only until our own end has connected.
  private static func loopbackPair() throws -> (ours: Int32, theirs: Int32) {
    func failure() -> AppFailure { AppFailure("No local connection: \(String(cString: strerror(errno)))") }
    let listener = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard listener >= 0 else { throw failure() }
    defer { close(listener) }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var size = socklen_t(MemoryLayout<sockaddr_in>.size)
    func with<T>(_ address: inout sockaddr_in, _ work: (UnsafeMutablePointer<sockaddr>) -> T) -> T {
      withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1, work) }
    }
    guard with(&address, { bind(listener, $0, size) }) == 0, listen(listener, 4) == 0,
      with(&address, { getsockname(listener, $0, &size) }) == 0
    else { throw failure() }
    let ours = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard ours >= 0 else { throw failure() }
    var own = sockaddr_in()
    guard with(&address, { connect(ours, $0, size) }) == 0, with(&own, { getsockname(ours, $0, &size) }) == 0 else {
      close(ours)
      throw failure()
    }
    while true {
      var peer = sockaddr_in()
      let theirs = with(&peer) { accept(listener, $0, &size) }
      guard theirs >= 0 else {
        close(ours)
        throw failure()
      }
      // Someone else on this Mac was faster: not ours.
      guard peer.sin_port == own.sin_port else {
        close(theirs)
        continue
      }
      var on: Int32 = 1
      for end in [ours, theirs] {
        _ = fcntl(end, F_SETFD, FD_CLOEXEC)
        setsockopt(end, IPPROTO_TCP, TCP_NODELAY, &on, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(end, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
      }
      return (ours, theirs)
    }
  }
}

/// Runs Homebrew's installs for a session (ssh-guard's `brokered`). Homebrew puts its own work in a macOS sandbox, and
/// macOS can't start one inside the session's, so these run here, outside it: still in Homebrew's own sandbox, on the
/// agent's input and output, and stopped with the session or when the agent's command goes away.
final class BrewBroker: @unchecked Sendable {
  private static let verbs: Set<String> = ["install", "reinstall", "upgrade", "postinstall"]
  private let path: String
  private let listener: Int32
  private let source: DispatchSourceRead
  private let lock = NSLock()
  private var running: Set<pid_t> = []

  init?(path: String) {
    unlink(path)
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    guard listener >= 0, path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    withUnsafeMutableBytes(of: &address.sun_path) { path.utf8CString.withUnsafeBytes($0.copyMemory) }
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard bound == 0, chmod(path, 0o600) == 0, listen(listener, 8) == 0 else {
      close(listener)
      return nil
    }
    _ = fcntl(listener, F_SETFD, FD_CLOEXEC)
    self.path = path
    self.listener = listener
    source = DispatchSource.makeReadSource(fileDescriptor: listener, queue: .global())
    source.setEventHandler { [weak self] in
      guard let self else { return }
      let connection = accept(listener, nil, nil)
      guard connection >= 0 else { return }
      _ = fcntl(connection, F_SETFD, FD_CLOEXEC)
      Thread.detachNewThread { self.serve(connection) }
    }
    source.setCancelHandler { close(listener) }
    source.resume()
  }

  func stop() {
    source.cancel()
    unlink(path)
    let groups = lock.withLock { running }
    for group in groups { kill(-group, SIGTERM) }
    DispatchQueue.global().asyncAfter(deadline: .now() + 3) { for group in groups { kill(-group, SIGKILL) } }
  }

  private func serve(_ connection: Int32) {
    defer { close(connection) }
    guard let (request, descriptors) = Self.receive(connection) else { return }
    defer { for descriptor in descriptors { close(descriptor) } }
    guard descriptors.count == 3, let arguments = request["arguments"] as? [String],
      let verb = arguments.first(where: { !$0.hasPrefix("-") }), Self.verbs.contains(verb),
      let brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].first(where: { (candidate: String) in access(candidate, X_OK) == 0 })
    else { return Self.answer(connection, 1) }
    let cwd = request["cwd"] as? String ?? NSHomeDirectory()
    var environment = (request["environment"] as? [String: String] ?? [:]).filter { $0.key != "PATH" }
    // The session's own folder first on PATH holds ssh-guard's stand-ins, which aren't needed out here.
    let path = (request["environment"] as? [String: String])?["PATH"]?.split(separator: ":")
      .filter { !$0.contains("/Agent Utilities/ssh/") }.joined(separator: ":")
    environment["PATH"] = path ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    environment["HOME"] = NSHomeDirectory()
    environment["USER"] = NSUserName()
    environment["LOGNAME"] = NSUserName()
    environment["SHELL"] = getpwuid(getuid()).map { String(cString: $0.pointee.pw_shell) } ?? "/bin/zsh"

    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    for (target, descriptor) in descriptors.enumerated() { posix_spawn_file_actions_adddup2(&actions, descriptor, Int32(target)) }
    posix_spawn_file_actions_addchdir_np(&actions, cwd)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF))
    posix_spawnattr_setpgroup(&attributes, 0)
    var everything = sigset_t()
    sigfillset(&everything)
    posix_spawnattr_setsigdefault(&attributes, &everything)
    let argv = (["brew"] + arguments).map { strdup($0) } + [nil]
    let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (argv + envp).forEach { free($0) } }
    var pid: pid_t = 0
    guard posix_spawn(&pid, brew, &actions, &attributes, argv, envp) == 0 else { return Self.answer(connection, 127) }
    lock.withLock { _ = running.insert(pid) }
    // The agent's command went away (Ctrl-C, a dropped connection): stop brew too.
    let watch = DispatchSource.makeReadSource(fileDescriptor: connection, queue: .global())
    watch.setEventHandler { kill(-pid, SIGTERM); watch.cancel() }
    watch.resume()
    var status: Int32 = 0
    while waitpid(pid, &status, 0) < 0, errno == EINTR {}
    watch.cancel()
    lock.withLock { _ = running.remove(pid) }
    let code = status & 0x7f == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    Self.answer(connection, code)
  }

  private static func answer(_ connection: Int32, _ code: Int32) {
    var value = code.bigEndian
    _ = withUnsafeBytes(of: &value) { write(connection, $0.baseAddress, 4) }
  }

  /// The request and the descriptors that came with it.
  private static func receive(_ connection: Int32) -> (Object, [Int32])? {
    var buffer = [UInt8](repeating: 0, count: 65_536)
    var control = [UInt8](repeating: 0, count: 64)
    let count = buffer.withUnsafeMutableBytes { bytes in
      control.withUnsafeMutableBytes { control in
        var part = iovec(iov_base: bytes.baseAddress, iov_len: bytes.count)
        return withUnsafeMutablePointer(to: &part) { part in
          var header = msghdr(
            msg_name: nil, msg_namelen: 0, msg_iov: part, msg_iovlen: 1, msg_control: control.baseAddress,
            msg_controllen: socklen_t(control.count), msg_flags: 0)
          return recvmsg(connection, &header, 0)
        }
      }
    }
    var descriptors: [Int32] = []
    control.withUnsafeBytes { raw in
      let length = Int(raw.load(fromByteOffset: 0, as: UInt32.self))
      guard length > 12, raw.load(fromByteOffset: 4, as: Int32.self) == SOL_SOCKET,
        raw.load(fromByteOffset: 8, as: Int32.self) == SCM_RIGHTS
      else { return }
      for offset in stride(from: 12, to: min(length, raw.count), by: 4) { descriptors.append(raw.load(fromByteOffset: offset, as: Int32.self)) }
    }
    guard count >= 4 else {
      descriptors.forEach { close($0) }
      return nil
    }
    var data = Data(buffer.prefix(count))
    let size = Int(data.prefix(4).reduce(0) { $0 << 8 | UInt32($1) })
    while data.count < 4 + size, size < 60_000 {
      let more = buffer.withUnsafeMutableBytes { read(connection, $0.baseAddress, $0.count) }
      if more < 0, errno == EINTR { continue }
      guard more > 0 else { break }
      data.append(contentsOf: buffer.prefix(more))
    }
    guard data.count == 4 + size, let request = try? JSONSerialization.jsonObject(with: data.dropFirst(4)) as? Object else {
      descriptors.forEach { close($0) }
      return nil
    }
    return (request, descriptors)
  }
}
