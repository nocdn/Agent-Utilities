import AppKit
import Foundation
import IOKit.pwr_mgt
import UniformTypeIdentifiers

/// Chrome control for agents, through OpenCode Browse (github.com/anomalyco/browse, MIT). Its relay runs on this
/// Mac at 127.0.0.1:19988 and its extension drives Chrome. This app keeps the relay running, forwards browse's own
/// tool list to the server as the "browser_" toolset (so every browse tool and option reaches agents exactly as
/// browse defines it), runs the calls against the relay, and pairs Chrome with one click.
enum Browse {
  static let prefix = "browser_"
  static let extensionID = "mfnicocicmmlkpjnaffgihfjhdgjkdjg"
  static let storeURL = URL(string: "https://chromewebstore.google.com/detail/\(extensionID)")!
  static let defaultPort = 19988
  static let installCommand =
    "curl -fsSL https://opencode.ai/browse/install | bash -s -- --no-setup"

  static var enabled: Bool { UserDefaults.standard.bool(forKey: "browserEnabled") }

  static let home = FileManager.default.homeDirectoryForCurrentUser
  private static let data = home.appendingPathComponent(".local/share/browse")
  private static let state = home.appendingPathComponent(".local/state/browse")

  /// Where the install script (and the other ways to install browse) put the executable.
  static var executable: URL? {
    ([".local/bin/browse", ".bun/bin/browse"].map { home.appendingPathComponent($0) }
      + ["/opt/homebrew/bin/browse", "/usr/local/bin/browse"].map { URL(fileURLWithPath: $0) })
      .first { FileManager.default.isExecutableFile(atPath: $0.path) }
  }

  /// The running relay's port (it moves to a fallback port when another program holds 19988).
  static var port: Int {
    let file = state.appendingPathComponent("relays/\(defaultPort)/relay.json")
    guard let bytes = try? Data(contentsOf: file),
      let relay = try? JSONSerialization.jsonObject(with: bytes) as? Object,
      let port = relay["port"] as? Int, port > 0, let pid = relay["pid"] as? Int, pid > 0,
      kill(pid_t(pid), 0) == 0 || errno == EPERM
    else { return defaultPort }
    return port
  }

  /// Read for every request: a reinstall can replace it.
  private static var token: String {
    let text = try? String(contentsOf: data.appendingPathComponent("relay-token"), encoding: .utf8)
    return text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  // MARK: Talking to the relay

  private static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.connectionProxyDictionary = [:]
    configuration.httpMaximumConnectionsPerHost = 64
    configuration.timeoutIntervalForResource = 20 * 60
    configuration.urlCache = nil
    return URLSession(configuration: configuration)
  }()

  private struct Reply {
    let status: Int
    let json: Any?
    var object: Object { json as? Object ?? [:] }
  }

  /// Nothing accepted the connection, so the request never reached a relay and is safe to repeat.
  private struct Unreachable: Error {}

  private static func send(
    _ method: String, _ path: String, headers: [String: String] = [:], body: Data? = nil,
    timeout: TimeInterval, auth: Bool = true
  ) async throws -> Reply {
    var request = URLRequest(
      url: URL(string: "http://127.0.0.1:\(port)\(path)")!,
      cachePolicy: .reloadIgnoringLocalCacheData,
      timeoutInterval: timeout)
    request.httpMethod = method
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    // The relay stops the calls of a client process that is gone.
    request.setValue(String(getpid()), forHTTPHeaderField: "OpenCode-Browser-Client-Pid")
    if auth { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    if let body {
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    do {
      let (bytes, response) = try await session.data(for: request)
      return Reply(
        status: (response as? HTTPURLResponse)?.statusCode ?? 0,
        json: try? JSONSerialization.jsonObject(with: bytes, options: [.fragmentsAllowed]))
    } catch let error as URLError
      where error.code == .cannotConnectToHost || error.code == .cannotFindHost
    {
      throw Unreachable()
    }
  }

  enum Probe {
    case running(Object)
    case absent
    case foreign(String)
  }

  /// What answers the relay's open `/version`.
  static func probe() async -> Probe {
    do {
      let reply = try await send("GET", "/version", timeout: 5, auth: false)
      let version = reply.object
      if reply.status == 200,
        ["version", "buildId", "instanceId", "startedAt"].allSatisfy({ version[$0] is String })
      {
        return .running(version)
      }
      // A relay still starting answers 503 with this code; any other answer is another program on the port.
      if reply.status == 503, version["code"] as? String == "relay-starting" { return .absent }
      return .foreign(
        "Port \(port) on \(DeviceName.current) is in use by another program, so the browse relay can't start there."
      )
    } catch is Unreachable {
      return .absent
    } catch {
      return .foreign("The browse relay didn't answer: \(error.localizedDescription)")
    }
  }

  private static let starts = Coalescer()

  /// The running relay's `/version`, starting the relay when none is listening.
  @discardableResult
  static func ensureRelay() async throws -> Object {
    if case .running(let version) = await probe() { return version }
    return try await starts.run("relay") { try await startRelay() } as? Object ?? [:]
  }

  private static func startRelay() async throws -> Object {
    if case .running(let version) = await probe() { return version }
    guard let executable else {
      throw AppFailure(
        "OpenCode Browse isn't installed on \(DeviceName.current). Ask the user to open Agent Utilities → Settings and click Install next to Chrome.",
        code: "feature_unavailable")
    }
    try spawnDetached(executable, ["serve"], environment: relayEnvironment())
    let deadline = Date().addingTimeInterval(15)
    while Date() < deadline {
      if case .running(let version) = await probe() { return version }
      try await Task.sleep(for: .milliseconds(100))
    }
    if case .foreign(let message) = await probe() {
      throw AppFailure(message, code: "browser_unavailable")
    }
    throw AppFailure(
      "The browse relay didn't start on \(DeviceName.current). Its log is ~/.local/state/browse/logs/relay.log.",
      code: "browser_unavailable")
  }

  /// The environment browse gives its relay: only what it needs (no secrets), plus Homebrew's folder so ffmpeg
  /// (for .mp4 and .webm recordings) is found, since apps don't get it on their PATH.
  private static func relayEnvironment() -> [String: String] {
    let names: Set = [
      "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LANGUAGE", "TZ",
      "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_BIN_HOME",
      "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
    ]
    var environment = ProcessInfo.processInfo.environment.filter {
      names.contains($0.key.uppercased()) || $0.key.hasPrefix("OPENCODE_BROWSER_")
        || $0.key.hasPrefix("LC_")
    }
    let path = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
    let extra = ["/opt/homebrew/bin", "/usr/local/bin", home.path + "/.local/bin"].filter {
      !path.split(separator: ":").contains(Substring($0))
    }
    environment["PATH"] = (extra + [path]).joined(separator: ":")
    environment["HOME"] = environment["HOME"] ?? home.path
    environment["TMPDIR"] = environment["TMPDIR"] ?? NSTemporaryDirectory()
    environment["LANG"] = environment["LANG"] ?? "en_US.UTF-8"
    // Started by an app, not a person in a terminal: it may restart itself onto an update.
    environment["OPENCODE_BROWSER_MANAGED_RELAY"] = "1"
    return environment
  }

  /// Starts a long-lived process in its own process group, through a shell that exits at once, so the process
  /// belongs to launchd rather than this app and outlives it.
  private static func spawnDetached(
    _ executable: URL, _ arguments: [String], environment: [String: String]
  )
    throws
  {
    let quoted = ([executable.path] + arguments).map {
      "'" + $0.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
    let script = quoted.joined(separator: " ") + " </dev/null >/dev/null 2>&1 &"
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    posix_spawnattr_setflags(
      &attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT))
    posix_spawnattr_setpgroup(&attributes, 0)
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    defer { posix_spawn_file_actions_destroy(&actions) }
    for fd: Int32 in 0...2 {
      posix_spawn_file_actions_addopen(&actions, fd, "/dev/null", fd == 0 ? O_RDONLY : O_WRONLY, 0)
    }
    let argv = ["/bin/sh", "-c", script].map { strdup($0) } + [nil]
    let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { (argv + envp).forEach { free($0) } }
    var pid: pid_t = 0
    let result = posix_spawn(&pid, "/bin/sh", &actions, &attributes, argv, envp)
    guard result == 0 else {
      throw AppFailure(
        "Couldn't start the browse relay: \(String(cString: strerror(result))).",
        code: "browser_unavailable")
    }
    // The shell exits once the relay is in the background; reap it.
    DispatchQueue.global().async {
      var status: Int32 = 0
      waitpid(pid, &status, 0)
    }
  }

  /// An authorized request, the way browse's own clients make it: a relay that is gone is started again and the
  /// request repeated once (only when it never reached a relay), and a relay starting or restarting onto an
  /// update answers 503 before running anything, so that answer waits for the new one.
  private static func authorized(
    _ method: String, _ path: String, headers: [String: String] = [:], body: Data? = nil,
    timeout: TimeInterval
  ) async throws -> Any? {
    try await ensureRelay()
    var unreachable = false
    var unauthorized = false
    var restarting = 0
    while true {
      let reply: Reply
      do {
        reply = try await send(method, path, headers: headers, body: body, timeout: timeout)
      } catch is Unreachable where !unreachable {
        unreachable = true
        try await ensureRelay()
        continue
      } catch is Unreachable {
        throw AppFailure(
          "The browse relay on \(DeviceName.current) isn't answering.", code: "browser_unavailable")
      } catch let error as URLError where error.code == .timedOut {
        throw AppFailure(
          "The browse relay on \(DeviceName.current) didn't answer in time.", code: "timeout")
      }
      let code = reply.object["code"] as? String
      if reply.status == 503, code == "relay-starting" || code == "relay-restarting",
        restarting < 150
      {
        restarting += 1
        try await Task.sleep(for: .milliseconds(100))
        try await ensureRelay()
        continue
      }
      if reply.status == 401, !unauthorized {
        unauthorized = true
        continue
      }
      guard (200..<300).contains(reply.status) else {
        let error = reply.object["error"]
        let message =
          (error as? Object)?["message"] as? String ?? error as? String ?? "HTTP \(reply.status)"
        throw AppFailure(
          "The browse relay answered \(reply.status): \(message)", code: "browser_error")
      }
      return reply.json
    }
  }

  static func extensionStatus() async throws -> Object {
    try await authorized("GET", "/extension/status", timeout: 10) as? Object ?? [:]
  }

  // MARK: Tools

  /// browse's tools and instructions as the server lists them, with `file` added.
  static func fetchToolset() async throws -> Object {
    let version = try await ensureRelay()["version"] as? String ?? ""
    // No client name: every tool, the plain ones and `execute` (code mode).
    let specs = try await authorized("GET", "/tools", timeout: 30) as? [Object] ?? []
    var tools: [Object] = specs.compactMap { spec in
      guard let name = spec["name"] as? String, let input = spec["inputSchema"] as? Object else {
        return nil
      }
      var tool: Object = [
        "name": name, "description": spec["description"] as? String ?? "", "inputSchema": input,
      ]
      if let output = spec["outputSchema"] as? Object { tool["outputSchema"] = output }
      return tool
    }
    guard !tools.isEmpty else {
      throw AppFailure("The browse relay listed no tools.", code: "browser_unavailable")
    }
    tools.append(BrowseFiles.spec)
    // The plain tools' guide ("opencode" is the client that gets it); `execute` explains itself.
    let guide =
      (try? await authorized(
        "GET", "/instructions", headers: ["OpenCode-Browser-Client": "opencode"], timeout: 10)
      as? Object)?["instructions"] as? String ?? ""
    return [
      "prefix": prefix, "source": "OpenCode Browse", "version": version,
      "instructions": guide.trimmingCharacters(in: .whitespacesAndNewlines) + "\n\n" + notes,
      "tools": tools,
    ]
  }

  private static var notes: String {
    """
    On this Mac (Agent Utilities):
    - The browser is Google Chrome on \(DeviceName.current), signed in as the user. `navigate` opens tabs in the background; the user may be using the Mac.
    - For many steps in one call, `execute` runs a script with a Playwright-style `page`, `snapshot()`, `ref()` and `browse.<tool>()`.
    - Paths in results are on the Mac. Pass one to `file` to get it: images come back inline, anything else as a download link. `file` without a path lists the newest downloads.
    - Send your own files to `upload` inline, as {name, data} with base64 data (about 10 MB per call).
    - If clicks and keys stop having an effect in a tab right after a sign-in, Chrome is probably showing a dialog over the page (a password warning, for example): continue in a new tab, or `handoff` so the user can close it.
    - If `status` says no browser is connected, `list_devices` shows what the user still has to do on the Mac (features.browser.next_step).
    - `handoff` and `demonstrate` also notify the user's iPhone. The user may be away from the Mac: keep the default timeout, and don't retry before it returns.
    """
  }

  /// Runs one `browser_*` command from the server.
  static func run(_ command: String, _ params: Object, id: String) async throws -> Object {
    guard enabled else {
      throw AppFailure(
        "The user turned off Control Chrome in Agent Utilities on \(DeviceName.current).",
        code: "feature_disabled")
    }
    let tool = String(command.dropFirst(prefix.count))
    if tool == BrowseFiles.name { return try await BrowseFiles.run(params) }
    if tool != "status" {
      await DisplayAwake.shared.hold()
      await wakeChrome()
    }
    let body = try JSONSerialization.data(withJSONObject: ["name": tool, "arguments": params])
    let result = try await authorized(
      "POST", "/tools/call", headers: ["OpenCode-Browser-Call": id], body: body, timeout: 16 * 60)
    return result as? Object ?? ["content": [["type": "text", "text": "(no output)"]]]
  }

  /// A paired Chrome that isn't running (or doesn't have the profile open) can't take calls: open the profile with
  /// the extension, in the background, and give the extension a moment to connect.
  static func wakeChrome() async {
    guard UserDefaults.standard.bool(forKey: "browserOpenChrome"),
      let status = try? await extensionStatus(), status["connected"] as? Bool != true,
      status["pairingState"] as? String == "paired-offline"
    else { return }
    _ = try? await starts.run("chrome") {
      guard let profile = Chrome.chosen(), profile.extensionEnabled else { return false }
      Chrome.open(profile: profile.directory)
      for _ in 0..<40 {
        try await Task.sleep(for: .milliseconds(500))
        if (try? await extensionStatus())?["connected"] as? Bool == true { return true }
      }
      return false
    }
  }

  // MARK: Setup

  /// Installs the browse executable (the official script, which checks the download's SHA-256) without setting up
  /// any agent's MCP config.
  static func install() async throws {
    let output = try await runProcess(
      URL(fileURLWithPath: "/bin/bash"), ["-c", installCommand], timeout: 300)
    guard executable != nil else {
      throw AppFailure(
        "Installing browse failed: \(output.suffix(300).trimmingCharacters(in: .whitespacesAndNewlines))"
      )
    }
  }

  /// Pairs Chrome without typing: `browse pair` mints a one-time code and waits for it, and the extension's own
  /// welcome page, opened with the code in the chosen profile, redeems it.
  static func pair(profile: String, onCode: @escaping @MainActor (String) -> Void) async throws {
    guard let executable else { throw AppFailure("Install browse first.") }
    try await ensureRelay()
    let process = Process()
    process.executableURL = executable
    process.arguments = ["pair", "--wait-seconds", "300"]
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = FileHandle.nullDevice
    process.standardInput = FileHandle.nullDevice
    try process.run()
    let finished = Task.detached {
      process.waitUntilExit()
      return process.terminationStatus
    }
    var lastLine = ""
    for try await line in pipe.fileHandleForReading.bytes.lines {
      lastLine = line
      guard let range = line.range(of: "Pairing code: ") else { continue }
      let code = String(line[range.upperBound...]).trimmingCharacters(in: .whitespaces)
      await onCode(code)
      let port = Browse.port == defaultPort ? "" : "&port=\(Browse.port)"
      Chrome.open(
        profile: profile, url: "chrome-extension://\(extensionID)/welcome.html#code=\(code)\(port)")
    }
    guard await finished.value == 0 else {
      throw AppFailure(lastLine.isEmpty ? "Pairing wasn't confirmed." : lastLine)
    }
  }

  /// Runs a short command and returns its output.
  private static func runProcess(_ executable: URL, _ arguments: [String], timeout: TimeInterval)
    async throws -> String
  {
    let process = Process()
    process.executableURL = executable
    process.arguments = arguments
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    process.standardInput = FileHandle.nullDevice
    try process.run()
    let killer = DispatchWorkItem { if process.isRunning { process.terminate() } }
    DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: killer)
    let output = try await Task.detached { () -> Data in
      let bytes = try pipe.fileHandleForReading.readToEnd() ?? Data()
      process.waitUntilExit()
      return bytes
    }.value
    killer.cancel()
    return String(decoding: output, as: UTF8.self)
  }
}

/// Chrome draws nothing while the display sleeps: screenshots, scrolling, recordings and anything waiting for the
/// next frame hang. Before a browser call this wakes the display (with the lid closed it goes offline instead, and
/// Chrome draws without one), then keeps it from sleeping until agents have left Chrome alone for five minutes.
final class DisplayAwake: @unchecked Sendable {
  static let shared = DisplayAwake()
  private let lock = NSLock()
  private var assertion: IOPMAssertionID = 0
  private var activity: IOPMAssertionID = 0
  private var until = Date.distantPast
  private let reason = "An agent is using Chrome through Agent Utilities" as CFString

  func hold(for seconds: TimeInterval = 300) async {
    let asleep = CGDisplayIsAsleep(CGMainDisplayID()) != 0
    lock.withLock {
      until = max(until, Date().addingTimeInterval(seconds))
      if asleep || assertion == 0 {
        IOPMAssertionDeclareUserActivity(reason, kIOPMUserActiveLocal, &activity)
      }
      if assertion == 0,
        IOPMAssertionCreateWithName(
          kIOPMAssertPreventUserIdleDisplaySleep as CFString,
          IOPMAssertionLevel(kIOPMAssertionLevelOn), reason, &assertion) == kIOReturnSuccess
      {
        release(after: seconds)
      }
    }
    guard asleep else { return }
    // Give the display (and Chrome's next frame) a moment.
    for _ in 0..<30 where CGDisplayIsAsleep(CGMainDisplayID()) != 0 {
      try? await Task.sleep(for: .milliseconds(100))
    }
    try? await Task.sleep(for: .milliseconds(500))
  }

  private func release(after seconds: TimeInterval) {
    DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { [self] in
      lock.withLock {
        let left = until.timeIntervalSinceNow
        if left > 1 { return release(after: left) }
        IOPMAssertionRelease(assertion)
        assertion = 0
      }
    }
  }
}

/// Runs one shared task per key: callers that arrive while it runs wait for the same result.
private actor Coalescer {
  private var running: [String: Task<Any, Error>] = [:]

  func run(_ key: String, _ work: @escaping @Sendable () async throws -> Any) async throws -> Any {
    if let task = running[key] { return try await task.value }
    let task = Task { try await work() }
    running[key] = task
    defer { running[key] = nil }
    return try await task.value
  }
}

/// Google Chrome's profiles, and opening one.
enum Chrome {
  static let app = URL(fileURLWithPath: "/Applications/Google Chrome.app")
  static let bundleID = "com.google.Chrome"
  private static let userData = Browse.home.appendingPathComponent(
    "Library/Application Support/Google/Chrome")

  struct Profile: Hashable, Identifiable {
    let directory: String
    let name: String
    let hasExtension: Bool
    let extensionEnabled: Bool
    var id: String { directory }
    var label: String { name == directory ? name : "\(name) (\(directory))" }
  }

  static var installed: Bool { FileManager.default.fileExists(atPath: app.path) }

  static func profiles() -> [Profile] {
    guard let state = json(userData.appendingPathComponent("Local State")),
      let cache = (state["profile"] as? Object)?["info_cache"] as? Object
    else { return [] }
    return cache.keys.sorted().map { directory in
      let name = (cache[directory] as? Object)?["name"] as? String ?? directory
      // Chrome keeps an extension's settings in Secure Preferences (or Preferences).
      let setting = ["Secure Preferences", "Preferences"].lazy.compactMap { file in
        ((json(userData.appendingPathComponent(directory).appendingPathComponent(file))?[
          "extensions"] as? Object)?["settings"] as? Object)?[Browse.extensionID] as? Object
      }.first
      let reasons = setting?["disable_reasons"]
      let enabled =
        setting != nil
        && ((reasons as? [Any])?.isEmpty ?? ((reasons as? Int).map { $0 == 0 } ?? true))
      return Profile(
        directory: directory, name: name, hasExtension: setting != nil, extensionEnabled: enabled)
    }
  }

  /// The profile agents use: the one picked in Settings, else the one with the extension, else "Agent".
  static func chosen(in list: [Profile] = profiles()) -> Profile? {
    let picked = UserDefaults.standard.string(forKey: "browserProfile")
    return list.first { $0.directory == picked } ?? list.first { $0.extensionEnabled }
      ?? list.first { $0.directory == "Agent" || $0.name == "Agent" }
      ?? list.first { $0.directory == "Default" } ?? list.first
  }

  /// Opens a window of the profile (and a URL in it) without bringing Chrome to the front when it isn't running.
  static func open(profile: String, url: String? = nil) {
    let arguments = ["--profile-directory=\(profile)"] + (url.map { [$0] } ?? [])
    if NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).isEmpty {
      let configuration = NSWorkspace.OpenConfiguration()
      configuration.activates = false
      configuration.arguments = arguments
      configuration.addsToRecentItems = false
      NSWorkspace.shared.openApplication(at: app, configuration: configuration)
    } else {
      // A running Chrome takes the command line from a second launch of its executable, which then exits.
      let process = Process()
      process.executableURL = app.appendingPathComponent("Contents/MacOS/Google Chrome")
      process.arguments = arguments
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      try? process.run()
    }
  }

  private static func json(_ url: URL) -> Object? {
    (try? Data(contentsOf: url)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? Object }
  }
}

/// `browser_file`: hands a file on the Mac to the agent, inline when it's a small image, otherwise as a download
/// link the server keeps for a day. Only browse's file folders (the temporary folders) and Downloads are reachable.
enum BrowseFiles {
  static let name = "file"
  static let inlineLimit = 3_500_000

  static let spec: Object = [
    "name": name,
    "description":
      "Get a file from the Mac the browser runs on: one a tool saved (`screenshot` or `screenshot_diff` with a path, `recording`, `pdf`, a path from `execute`) or one the browser downloaded. Images up to 3.5 MB come back as images unless `link` is true; other files come back as a download link that works for 24 hours. Without `path`, lists the newest files in Downloads.",
    "inputSchema": [
      "type": "object",
      "properties": [
        "path": [
          "type": "string",
          "description":
            "The absolute path a tool returned, or the name of a file in Downloads.",
        ],
        "link": ["type": "boolean", "description": "Return a download link even for an image."],
      ],
      "additionalProperties": false,
    ] as Object,
  ]

  private static var downloads: URL {
    FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
  }

  private static var roots: [String] {
    [NSTemporaryDirectory(), "/tmp", downloads.path].compactMap(real).map {
      $0.hasSuffix("/") ? $0 : $0 + "/"
    }
  }

  private static func real(_ path: String) -> String? {
    guard let resolved = realpath(path, nil) else { return nil }
    defer { free(resolved) }
    return String(cString: resolved)
  }

  static func run(_ params: Object) async throws -> Object {
    guard let raw = (params["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
      !raw.isEmpty
    else { return listDownloads() }
    let candidate = raw.contains("/") ? raw : downloads.appendingPathComponent(raw).path
    guard let path = real((candidate as NSString).expandingTildeInPath) else {
      throw AppFailure("No file at \(raw) on \(DeviceName.current).", code: "not_found")
    }
    guard roots.contains(where: { path.hasPrefix($0) }) else {
      throw AppFailure(
        "file only reads browse's temporary folders and Downloads on \(DeviceName.current).",
        code: "invalid")
    }
    let url = URL(fileURLWithPath: path)
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard values.isRegularFile == true, let size = values.fileSize else {
      throw AppFailure("\(raw) isn't a file.", code: "invalid")
    }
    let type = UTType(filenameExtension: url.pathExtension)
    let mime = type?.preferredMIMEType ?? "application/octet-stream"
    let summary =
      "\(url.lastPathComponent), \(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)), \(mime)"
    if params["link"] as? Bool != true, type?.conforms(to: .image) == true, size <= inlineLimit,
      ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime)
    {
      let bytes = try Data(contentsOf: url)
      return [
        "content": [
          ["type": "text", "text": summary],
          ["type": "image", "data": bytes.base64EncodedString(), "mimeType": mime],
        ]
      ]
    }
    let link = try await upload(url, mime: mime)
    let address = link["url"] as? String ?? ""
    return [
      "content": [
        [
          "type": "text",
          "text":
            "\(summary)\nDownload (until \(link["expiresAt"] as? String ?? "tomorrow")): \(address)",
        ]
      ],
      "structuredContent": [
        "url": address, "name": url.lastPathComponent, "size": size, "mimeType": mime,
        "expiresAt": link["expiresAt"] ?? NSNull(),
      ],
    ]
  }

  private static func listDownloads() -> Object {
    let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
    let items =
      (try? FileManager.default.contentsOfDirectory(
        at: downloads, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? []
    let files = items.compactMap { url -> (URL, Date, Int)? in
      guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
      return (url, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
    }.sorted { $0.1 > $1.1 }.prefix(20)
    let iso = ISO8601DateFormatter()
    let list: [Object] = files.map { url, date, size in
      var entry: Object = [
        "name": url.lastPathComponent, "path": url.path, "size": size,
        "modified": iso.string(from: date),
      ]
      if url.pathExtension == "crdownload" { entry["downloading"] = true }
      return entry
    }
    let text =
      list.isEmpty
      ? "Downloads is empty."
      : list.map { "\($0["name"]!)  \($0["size"]!) bytes  \($0["modified"]!)" }.joined(
        separator: "\n")
    return ["content": [["type": "text", "text": text]], "structuredContent": ["downloads": list]]
  }

  /// Uploads to the server, which answers with a download link.
  private static func upload(_ file: URL, mime: String) async throws -> Object {
    guard
      let server = UserDefaults.standard.string(forKey: "server").flatMap(ServerAddress.normalize),
      var address = URLComponents(string: server + "/device/files")
    else { throw AppFailure("The Mac has no server set up.") }
    address.queryItems = [URLQueryItem(name: "name", value: file.lastPathComponent)]
    var request = URLRequest(url: address.url!, timeoutInterval: 600)
    request.httpMethod = "POST"
    request.setValue("Bearer " + Credential.load(), forHTTPHeaderField: "Authorization")
    request.setValue(mime, forHTTPHeaderField: "Content-Type")
    let (bytes, response) = try await URLSession.shared.upload(for: request, fromFile: file)
    let reply = (try? JSONSerialization.jsonObject(with: bytes) as? Object) ?? [:]
    guard (response as? HTTPURLResponse)?.statusCode == 200, let path = reply["path"] as? String
    else {
      throw AppFailure(
        "The server didn't take the file: \(reply["message"] as? String ?? String(decoding: bytes.prefix(200), as: UTF8.self))"
      )
    }
    var link = reply
    link["url"] = server + path
    return link
  }
}

/// Keeps the relay running and watches browse and Chrome for Settings and the server: the toolset agents see,
/// whether Chrome is connected, and what the user still has to do.
@MainActor
final class BrowserMonitor: ObservableObject {
  static let shared = BrowserMonitor()

  enum Step: Equatable {
    case install, addExtension, enableExtension, pair, openChrome
  }

  @Published private(set) var summary = "Checking…"
  @Published private(set) var step: Step?
  @Published private(set) var profiles: [Chrome.Profile] = []
  @Published private(set) var working: String?
  @Published var issue = ""
  /// Called when what the server should know changed (the toolset, or the connection to Chrome).
  var onChange: (() -> Void)?

  private(set) var toolset: Object?
  private var version: String?
  private var extensionState: Object = [:]
  private var reported = ""
  private var loop: Task<Void, Never>?
  private var autoPaired: Date?
  private var refreshing = false
  private let cache = LocalSetup.support.appendingPathComponent("browser-toolset.json")

  private init() {
    if let bytes = try? Data(contentsOf: cache) {
      toolset = try? JSONSerialization.jsonObject(with: bytes) as? Object
    }
  }

  func start() {
    loop?.cancel()
    loop = Task {
      while !Task.isCancelled {
        await refresh()
        // Every few seconds while the user sets Chrome up (so pairing follows right away), else every half minute.
        let settingUp = Browse.enabled && step != nil && step != .install
        try? await Task.sleep(for: .seconds(settingUp ? 4 : 30))
      }
    }
  }

  /// The tool names the server routes to this Mac.
  var capabilities: [String] {
    guard Browse.enabled else { return [] }
    return (toolset?["tools"] as? [Object] ?? []).compactMap { $0["name"] as? String }.map {
      Browse.prefix + $0
    }
  }

  var toolsets: [Object] { Browse.enabled ? (toolset.map { [$0] } ?? []) : [] }

  /// For list_devices: on or off, and what's set up.
  func report() -> Object {
    var report: Object = [
      "enabled": Browse.enabled, "installed": Browse.executable != nil, "summary": summary,
    ]
    guard Browse.enabled else { return report }
    report["version"] = version ?? NSNull()
    report["profile"] = Chrome.chosen(in: profiles)?.label ?? NSNull()
    report["connected"] = extensionState["connected"] as? Bool ?? false
    report["pairing"] = extensionState["pairingState"] ?? NSNull()
    if extensionState["connected"] as? Bool != true {
      report["next_step"] = step.map(advice) ?? extensionState["nextStep"] ?? NSNull()
    }
    return report
  }

  func refresh() async {
    guard !refreshing else { return }
    refreshing = true
    defer { refreshing = false }
    profiles = Chrome.profiles()
    guard Browse.enabled else {
      summary = "Off"
      step = nil
      notify()
      return
    }
    guard Browse.executable != nil else {
      summary = "Browse isn't installed"
      step = .install
      notify()
      return
    }
    do {
      let running = try await Browse.ensureRelay()
      let current = running["version"] as? String
      if toolset == nil || current != version || toolset?["version"] as? String != current {
        let fresh = try await Browse.fetchToolset()
        toolset = fresh
        if let bytes = try? JSONSerialization.data(withJSONObject: fresh) {
          try? FileManager.default.createDirectory(
            at: cache.deletingLastPathComponent(), withIntermediateDirectories: true)
          try? bytes.write(to: cache, options: .atomic)
        }
      }
      version = current
      extensionState = try await Browse.extensionStatus()
      describe()
      // The extension just arrived in the profile: pair it without waiting for a click (once every 10 minutes).
      if step == .pair, working == nil,
        autoPaired.map({ Date().timeIntervalSince($0) > 600 }) ?? true
      {
        autoPaired = Date()
        perform(.pair)
      }
    } catch {
      summary = error.localizedDescription
      step = nil
    }
    notify()
  }

  /// What an agent tells the user (browse's own advice names its command-line tool, which the user doesn't need).
  private func advice(_ step: Step) -> String {
    let mac = DeviceName.current
    switch step {
    case .install:
      return
        "Ask the user to open Agent Utilities → Settings on \(mac) and click Install next to Chrome."
    case .addExtension:
      return
        "Ask the user to add the Browse extension to Chrome on \(mac): in Agent Utilities → Settings, click Add to Chrome, then Add to Chrome on the store page. Agent Utilities pairs it by itself."
    case .enableExtension:
      return
        "The Browse extension is turned off in Chrome on \(mac). Ask the user to click Turn On in Agent Utilities → Settings."
    case .pair:
      return
        "Agent Utilities on \(mac) is pairing Chrome. If it isn't connected within a minute, ask the user to click Pair in Agent Utilities → Settings."
    case .openChrome:
      return
        "Chrome isn't open on \(mac). Browser tools open it by themselves; if that keeps failing, ask the user to open Chrome."
    }
  }

  private func describe() {
    let profile = Chrome.chosen(in: profiles)
    switch extensionState["pairingState"] as? String {
    case "connected":
      let names = (extensionState["browsers"] as? [Object] ?? []).compactMap {
        $0["name"] as? String
      }
      summary = names.isEmpty ? "Connected" : "Connected · " + names.joined(separator: ", ")
      step = nil
    case "paired-offline":
      summary = "Paired · Chrome isn't open"
      step = .openChrome
    default:
      if profile?.hasExtension != true {
        summary = "Add the Browse extension"
        step = .addExtension
      } else if profile?.extensionEnabled != true {
        summary = "The extension is turned off"
        step = .enableExtension
      } else {
        summary = "Not paired yet"
        step = .pair
      }
    }
  }

  /// Tells the server when something agents see changed.
  private func notify() {
    let key = [
      String(Browse.enabled), version ?? "", summary,
      String(describing: (toolset?["tools"] as? [Object])?.count),
    ].joined(separator: "|")
    guard key != reported else { return }
    reported = key
    onChange?()
  }

  func perform(_ step: Step) {
    guard working == nil else { return }
    issue = ""
    let profile = Chrome.chosen(in: profiles)?.directory ?? "Default"
    switch step {
    case .install:
      run("Installing…") { try await Browse.install() }
    case .addExtension:
      Chrome.open(profile: profile, url: Browse.storeURL.absoluteString)
      NSApp.deactivate()
      issue = "Click Add to Chrome in Chrome, then Pair here."
      pollUntilChanged()
    case .enableExtension:
      Chrome.open(profile: profile, url: "chrome://extensions/?id=\(Browse.extensionID)")
      pollUntilChanged()
    case .openChrome:
      Chrome.open(profile: profile)
      pollUntilChanged()
    case .pair:
      run("Pairing…") {
        try await Browse.pair(profile: profile) { code in
          BrowserMonitor.shared.working = "Pairing… code \(code)"
        }
      }
    }
  }

  private func run(_ label: String, _ work: @escaping () async throws -> Void) {
    working = label
    Task {
      do { try await work() } catch { issue = error.localizedDescription }
      working = nil
      await refresh()
    }
  }

  /// Checks every two seconds for a minute, while the user acts in Chrome.
  private func pollUntilChanged() {
    let before = summary
    Task {
      for _ in 0..<30 {
        try? await Task.sleep(for: .seconds(2))
        await refresh()
        if summary != before { return }
      }
    }
  }
}
