import AppKit
import CoreServices
import Foundation
import Network
import ServiceManagement
import SystemConfiguration

@MainActor
final class Connection: ObservableObject {
  @Published var status = "Disconnected"
  private var session: Task<Void, Never>?
  private var socket: URLSessionWebSocketTask?
  private let worker = DispatchQueue(label: "org.bartoszbak.agent-utilities.commands")
  private var active: [String: URLSessionWebSocketTask] = [:]
  private var configuration = UUID()
  private var responses: [String: (Date, Object)] = [:]
  private let defaults = UserDefaults.standard
  private let deviceID: String
  private let network = NWPathMonitor()
  private var wakeObserver: NSObjectProtocol?
  /// True from the server's welcome until the connection fails.
  private var online = false
  /// Set when the network comes back, to cut the current reconnect wait short.
  private var retryNow = false
  private var lastNetworkUp: Bool?

  init() {
    deviceID = UserDefaults.standard.string(forKey: "deviceID") ?? UUID().uuidString
    defaults.set(deviceID, forKey: "deviceID")
    // A drop that happens while the Mac sleeps or switches networks leaves a socket the server has
    // already closed; check it straight away instead of waiting for the next heartbeat.
    wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in Task { @MainActor in self?.recheck() } }
    network.pathUpdateHandler = { [weak self] path in
      let up = path.status == .satisfied
      Task { @MainActor in self?.networkChanged(up: up) }
    }
    network.start(queue: DispatchQueue(label: "org.bartoszbak.agent-utilities.network"))
  }

  func reconnect() {
    online = false
    retryNow = false
    configuration = UUID()
    responses.removeAll()
    active.removeAll()
    session?.cancel()
    socket?.cancel(with: .goingAway, reason: nil)
    socket = nil
    var token = Credential.load()
    var raw = defaults.string(forKey: "server").flatMap(ServerAddress.normalize)
    var allowed = "https"
    #if DEBUG
      // A server on this Mac, for testing (see AGENTS.md).
      let environment = ProcessInfo.processInfo.environment
      if let test = environment["AU_TEST_SERVER"], test.hasPrefix("http://127.0.0.1:") {
        (raw, allowed, token) = (test, "http", environment["AU_TEST_TOKEN"] ?? "")
      }
    #endif
    guard let raw, var url = URLComponents(string: raw),
      url.scheme == allowed, url.host != nil, url.user == nil, url.password == nil, !token.isEmpty
    else {
      status = "Set an HTTPS server URL and access token."
      return
    }
    url.scheme = allowed == "https" ? "wss" : "ws"
    url.query = nil
    url.fragment = nil
    let base = url.url
    url.path =
      url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty
      ? "/device/ws" : url.path.trimmingSuffix("/") + "/device/ws"
    guard let endpoint = url.url else {
      status = "Invalid server URL"
      return
    }
    var req = URLRequest(url: endpoint)
    req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
    session = Task {
      var delay = 1
      while !Task.isCancelled {
        let ws = URLSession.shared.webSocketTask(with: req)
        socket = ws
        status = "Connecting…"
        ws.resume()
        do {
          try await send(await hello(), ws)
          let beat = Task { await heartbeat(ws) }
          defer { beat.cancel() }
          while !Task.isCancelled {
            let msg = try await ws.receive()
            guard socket === ws else { return }
            let data: Data
            switch msg {
            case .data(let d): data = d
            case .string(let s): data = Data(s.utf8)
            @unknown default: continue
            }
            guard let json = try JSONSerialization.jsonObject(with: data) as? Object else {
              continue
            }
            if json["type"] as? String == "welcome" {
              status = "Connected"
              online = true
              delay = 1
              for item in json["pending"] as? [Object] ?? [] { accept(item, ws) }
            } else if json["type"] as? String == "ssh_connect", let base {
              RemoteShell.shared.connect(json, server: base, token: token)
            } else {
              accept(json, ws)
            }
          }
        } catch {
          guard !Task.isCancelled, socket === ws else { return }
          online = false
          status = "Reconnecting · " + error.localizedDescription
          ws.cancel(with: .goingAway, reason: nil)
          // Waits a second at a time so a returning network can retry at once.
          for _ in 0..<delay where !retryNow && !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
          }
          delay = retryNow ? 1 : min(30, delay * 2)
          retryNow = false
        }
      }
    }
  }

  /// The server can close the connection without the Mac hearing about it (a network blip drops the
  /// close), and the Mac only notices when it next sends. Ping regularly so a dead socket is replaced.
  private func heartbeat(_ ws: URLSessionWebSocketTask) async {
    while !Task.isCancelled, socket === ws {
      try? await Task.sleep(for: .seconds(25))
      guard !Task.isCancelled, socket === ws else { return }
      if await !Self.ping(ws) {
        drop(ws)
        return
      }
    }
  }

  /// Wi-Fi coming back (or any other network change) checks the connection or retries at once.
  private func networkChanged(up: Bool) {
    defer { lastNetworkUp = up }
    guard up, lastNetworkUp != nil else { return }
    recheck()
  }

  /// After wake or a network change: test a live connection, or stop waiting and retry a dead one.
  private func recheck() {
    if online { checkAlive() } else { retryNow = true }
  }

  /// Pings now (after wake or a network change) and reconnects if the server doesn't answer.
  func checkAlive() {
    guard let ws = socket else { return }
    Task {
      if await !Self.ping(ws) { drop(ws) }
    }
  }

  private func drop(_ ws: URLSessionWebSocketTask) {
    guard socket === ws else { return }
    online = false
    status = "Reconnecting · the server stopped answering"
    // Fails the pending receive, which sends the session loop round to reconnect.
    ws.cancel(with: .goingAway, reason: nil)
  }

  private nonisolated static func ping(_ ws: URLSessionWebSocketTask, timeout: TimeInterval = 10)
    async -> Bool
  {
    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      let answer = OneAnswer(continuation)
      ws.sendPing { error in answer.give(error == nil) }
      DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { answer.give(false) }
    }
  }

  /// Who this Mac is, what it can run, and which permissions and switches are on (shown by list_devices).
  private func hello(_ type: String = "hello") async -> Object {
    var features = await Task.detached { MacFeatures.report() }.value
    let browser = BrowserMonitor.shared
    features["browser"] = browser.report()
    features["ssh"] = RemoteShell.shared.report()
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    return [
      "type": type,
      "device": [
        "id": deviceID, "name": DeviceName.current, "platform": "macOS",
        "model": MacFeatures.model, "appVersion": version ?? "1.0",
        "systemVersion": ProcessInfo.processInfo.operatingSystemVersionString,
        "timeZone": TimeZone.current.identifier,
      ],
      "capabilities": Notes.commands + Messages.commands + browser.capabilities + RemoteShell.commands,
      // Tools this Mac defines itself: browse's, listed by the server as browser_*.
      "toolsets": browser.toolsets,
      "permissions": ["features": features],
      "ssh": RemoteShell.shared.openSessions(),
    ]
  }

  /// Re-reports permissions and switches after they change.
  func sendStatus() {
    guard let ws = socket else { return }
    Task { try? await send(await hello("status"), ws) }
  }

  private func send(_ obj: Object, _ ws: URLSessionWebSocketTask) async throws {
    let data = try JSONSerialization.data(withJSONObject: obj)
    try await ws.send(.string(String(decoding: data, as: UTF8.self)))
  }

  private func accept(_ item: Object, _ ws: URLSessionWebSocketTask) {
    guard item["type"] as? String == "command", let id = item["requestId"] as? String,
      UUID(uuidString: id) != nil,
      let cmd = item["command"] as? String, let params = item["params"] as? Object
    else { return }
    responses = responses.filter { $0.value.0.timeIntervalSinceNow > -600 }
    if let cached = responses[id] {
      Task { try? await send(cached.1, ws) }
      return
    }
    let existing = active.updateValue(ws, forKey: id)
    guard existing == nil else { return }
    let origin = configuration
    Task {
      defer { if origin == configuration { active.removeValue(forKey: id) } }
      var reply: Object = ["type": "command_result", "requestId": id]
      do {
        try await send(["type": "request_state", "requestId": id, "state": "running"], ws)
        guard socket === ws else { return }
        let result: Object
        if cmd.hasPrefix(Browse.prefix) {
          // Browser calls run side by side (several agents, several tabs) and can wait minutes for the user.
          result = try await Browse.run(cmd, params, id: id)
        } else if RemoteShell.commands.contains(cmd) {
          result = try await RemoteShell.shared.run(cmd, params)
        } else {
          result = try await withCheckedThrowingContinuation { continuation in
            worker.async {
              continuation.resume(with: Result { try Self.execute(cmd, params, id: id) })
            }
          }
        }
        reply["ok"] = true
        reply["result"] = result
      } catch {
        reply["ok"] = false
        reply["error"] = [
          "code": (error as? AppFailure)?.code ?? "failed", "message": error.localizedDescription,
        ]
      }
      guard configuration == origin else { return }
      responses[id] = (Date(), reply)
      if let current = active[id], current === socket { try? await send(reply, current) }
    }
  }

  nonisolated private static func execute(_ cmd: String, _ params: Object, id: String) throws
    -> Object
  {
    let d = UserDefaults.standard
    guard d.bool(forKey: "setup"), d.string(forKey: "backupDestination") == nil else {
      throw AppFailure(
        "Agent Utilities on the Mac hasn't been set up yet. Ask the user to open it and grant its permissions.",
        code: "permission_needed")
    }
    if Messages.commands.contains(cmd) {
      guard d.bool(forKey: "messagesEnabled") else {
        throw AppFailure(
          "The user turned off Messages access in Agent Utilities on the Mac.",
          code: "feature_disabled")
      }
      return try Messages(db: ReadDatabase(url: Messages.url)).run(cmd, params)
    }
    guard Notes.commands.contains(cmd) else {
      throw AppFailure("Unknown command \(cmd).", code: "unknown_command")
    }
    guard d.bool(forKey: "notesEnabled") else {
      throw AppFailure(
        "The user turned off Notes access in Agent Utilities on the Mac.", code: "feature_disabled")
    }
    if Notes.writes.contains(cmd) {
      guard d.bool(forKey: "writesEnabled") else {
        throw AppFailure(
          "The user turned off note editing in Agent Utilities on the Mac (reading still works).",
          code: "feature_disabled")
      }
      // An interrupted Apple Event might have succeeded. Never replay the mutation after a restart.
      var claimed = (d.dictionary(forKey: "writeRequests") as? [String: Date] ?? [:]).filter {
        $0.value.timeIntervalSinceNow > -3600
      }
      guard claimed[id] == nil else {
        throw AppFailure(
          "This change was already attempted. Read the note to check whether it was applied.",
          code: "conflict")
      }
      claimed[id] = Date()
      d.set(claimed, forKey: "writeRequests")
      d.synchronize()
    }
    return try Notes.run(cmd, params)
  }
}

extension String {
  fileprivate func trimmingSuffix(_ suffix: Character) -> String {
    last == suffix ? String(dropLast()) : self
  }
}

enum ServerAddress {
  /// Accepts "utilities.example.com", "https://utilities.example.com/" and the like: adds https://
  /// when the scheme is missing and drops trailing slashes. Plain http:// isn't allowed.
  static func normalize(_ input: String) -> String? {
    var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    if !text.contains("://") { text = "https://" + text }
    while text.hasSuffix("/") { text.removeLast() }
    guard let url = URLComponents(string: text), url.scheme?.lowercased() == "https",
      let host = url.host, !host.isEmpty, host.contains(".") || host == "localhost"
    else { return nil }
    return text
  }
}

/// The name agents see: the one set in Settings, otherwise the computer name.
enum DeviceName {
  static var computer: String { (SCDynamicStoreCopyComputerName(nil, nil) as String?) ?? "Mac" }

  static var custom: String {
    UserDefaults.standard.string(forKey: "deviceName")?.trimmingCharacters(
      in: .whitespacesAndNewlines)
      ?? ""
  }

  static var current: String { custom.isEmpty ? computer : custom }
}

enum MacFeatures {
  static let model: String = {
    var size = 0
    sysctlbyname("hw.model", nil, &size, nil, 0)
    var bytes = [CChar](repeating: 0, count: max(size, 1))
    sysctlbyname("hw.model", &bytes, &size, nil, 0)
    return String(cString: bytes)
  }()

  static func report() -> Object {
    let d = UserDefaults.standard
    let disk = fullDiskAccess()
    return [
      "setup_complete": d.bool(forKey: "setup"),
      "open_at_login": SMAppService.mainApp.status == .enabled,
      "full_disk_access": disk,
      "notes": [
        "enabled": d.bool(forKey: "notesEnabled"), "editing": d.bool(forKey: "writesEnabled"),
        "keep_syncing": d.bool(forKey: "keepNotesSyncing"), "authorization": notesAutomation(),
      ],
      "messages": [
        "enabled": d.bool(forKey: "messagesEnabled"),
        "authorization": disk ? "authorized" : "needs Full Disk Access",
      ],
      "contacts": ["authorization": ContactBook.isAuthorized ? "authorized" : "not authorized"],
    ]
  }

  /// Full Disk Access is only visible by trying: TCC refuses the open itself.
  static func fullDiskAccess() -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: Messages.url) else { return false }
    try? handle.close()
    return true
  }

  /// Apple Events permission for Notes, without prompting.
  static func notesAutomation() -> String {
    var target = AEAddressDesc()
    let bundle = Array("com.apple.Notes".utf8)
    guard AECreateDesc(typeApplicationBundleID, bundle, bundle.count, &target) == noErr else {
      return "unknown"
    }
    defer { AEDisposeDesc(&target) }
    let status = AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, false)
    switch Int(status) {
    case Int(noErr): return "authorized"
    case errAEEventNotPermitted: return "denied"
    case errAEEventWouldRequireUserConsent: return "not determined"
    case procNotFound: return "unknown (Notes isn't running)"
    default: return "unknown (\(status))"
    }
  }
}

/// Resumes a continuation once: with the pong, or with the timeout, whichever comes first.
private final class OneAnswer: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Bool, Never>?

  init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }

  func give(_ value: Bool) {
    lock.withLock {
      continuation?.resume(returning: value)
      continuation = nil
    }
  }
}
