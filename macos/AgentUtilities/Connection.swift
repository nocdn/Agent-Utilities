import AppKit
import Foundation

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

  init() {
    deviceID = UserDefaults.standard.string(forKey: "deviceID") ?? UUID().uuidString
    defaults.set(deviceID, forKey: "deviceID")
  }

  func reconnect() {
    configuration = UUID()
    responses.removeAll()
    active.removeAll()
    session?.cancel()
    socket?.cancel(with: .goingAway, reason: nil)
    socket = nil
    let token = Credential.load()
    guard let raw = defaults.string(forKey: "server").flatMap(ServerAddress.normalize),
      var url = URLComponents(string: raw),
      url.scheme == "https", url.host != nil, url.user == nil, url.password == nil, !token.isEmpty
    else {
      status = "Set an HTTPS server URL and access token."
      return
    }
    url.scheme = "wss"
    url.path =
      url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).isEmpty
      ? "/device/ws" : url.path.trimmingSuffix("/") + "/device/ws"
    url.query = nil
    url.fragment = nil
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
          try await send(
            [
              "type": "hello",
              "device": [
                "id": deviceID, "name": Host.current().localizedName ?? "Mac", "platform": "macOS",
                "systemVersion": ProcessInfo.processInfo.operatingSystemVersionString,
                "timeZone": TimeZone.current.identifier,
              ],
              "capabilities": Notes.commands + Messages.commands,
            ], ws)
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
              delay = 1
              for item in json["pending"] as? [Object] ?? [] { accept(item, ws) }
            } else {
              accept(json, ws)
            }
          }
        } catch {
          guard !Task.isCancelled, socket === ws else { return }
          status = "Reconnecting · " + error.localizedDescription
          ws.cancel(with: .goingAway, reason: nil)
          try? await Task.sleep(for: .seconds(delay))
          delay = min(30, delay * 2)
        }
      }
    }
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
        let result: Object = try await withCheckedThrowingContinuation { continuation in
          worker.async {
            continuation.resume(with: Result { try Self.execute(cmd, params, id: id) })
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
