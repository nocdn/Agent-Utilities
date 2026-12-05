import Foundation

/// The HTTP half of the device protocol. Used by the app when it has no socket and by the notification
/// service extension, which never has one.
enum DeviceAPI {
    /// Posts one device message. Returns true once the server acknowledged it.
    @discardableResult
    static func post(_ message: [String: Any], attempts: Int = 1) async -> Bool {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false else { return false }
        var payload = message
        payload["deviceId"] = AppSettings.deviceID
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return false }
        var request = URLRequest(url: base.appending(path: "api/device/messages"))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = body
        for attempt in 1...max(attempts, 1) {
            if let (_, response) = try? await URLSession.shared.data(for: request),
               (response as? HTTPURLResponse)?.statusCode == 200 {
                return true
            }
            if attempt < attempts { try? await Task.sleep(for: .seconds(Double(attempt))) }
        }
        DiagnosticsLog.log("HTTP send failed: \(message["type"] as? String ?? "?")")
        return false
    }

    /// Requests the server is still waiting on for this device (location requests and commands).
    static func pending() async -> [[String: Any]] {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false,
              var components = URLComponents(url: base.appending(path: "api/device/pending"), resolvingAgainstBaseURL: false) else { return [] }
        components.queryItems = [URLQueryItem(name: "deviceId", value: AppSettings.deviceID)]
        guard let url = components.url else { return [] }
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
        return json["pending"] as? [[String: Any]] ?? []
    }
}

/// Makes sure a command runs once even though the app (silent push, socket, notification tap) and the
/// notification extension (alert push) can all receive the same request. A claim is a file created
/// atomically in the app group container; the finished command writes its summary into it.
enum RequestClaims {
    struct Summary: Codable {
        var title: String
        var body: String
    }

    private static let directory: URL? = {
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier) else { return nil }
        let url = container.appending(path: "Library/Claims")
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    private static func file(_ id: String) -> URL? {
        let safe = id.filter { $0.isLetter || $0.isNumber || $0 == "-" }
        guard safe.isEmpty == false else { return nil }
        return directory?.appending(path: safe)
    }

    /// True if this process now owns the request.
    static func claim(_ id: String) -> Bool {
        guard let url = file(id) else { return true }
        let descriptor = open(url.path, O_CREAT | O_EXCL | O_WRONLY, 0o644)
        guard descriptor >= 0 else { return false }
        close(descriptor)
        return true
    }

    /// Gives the request back, e.g. when it needs the user to open the app first.
    static func release(_ id: String) {
        guard let url = file(id) else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// What a finished command produced. `message` is the `command_result` for the server; if posting it
    /// failed, whichever process wakes next delivers it (the command itself never runs twice).
    struct Record: Codable {
        var summary: Summary
        var message: Data?
        var delivered: Bool
    }

    static func finish(_ id: String, summary: Summary, message: [String: Any]?, delivered: Bool = false) {
        guard let url = file(id) else { return }
        let record = Record(summary: summary, message: message.flatMap { try? JSONSerialization.data(withJSONObject: $0) }, delivered: delivered)
        guard let data = try? JSONEncoder().encode(record) else { return }
        try? data.write(to: url, options: .atomic)
    }

    static func record(_ id: String) -> Record? {
        guard let url = file(id), let data = try? Data(contentsOf: url), data.isEmpty == false else { return nil }
        return try? JSONDecoder().decode(Record.self, from: data)
    }

    static func markDelivered(_ id: String) {
        guard var record = record(id) else { return }
        record.delivered = true
        guard let url = file(id), let data = try? JSONEncoder().encode(record) else { return }
        try? data.write(to: url, options: .atomic)
    }

    /// Waits for another process to finish a request it claimed. Nil if it's still running or gave the request back.
    static func waitForRecord(_ id: String, timeout: TimeInterval) async -> Record? {
        guard let url = file(id) else { return nil }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let record = record(id) { return record }
            if FileManager.default.fileExists(atPath: url.path) == false { return nil }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return nil
    }

    /// Posts a result another process saved but couldn't deliver.
    @discardableResult
    static func deliverSaved(_ id: String, waiting timeout: TimeInterval) async -> Record? {
        guard let record = await waitForRecord(id, timeout: timeout) else { return nil }
        if record.delivered == false, let data = record.message,
           let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if await DeviceAPI.post(message, attempts: 3) {
                markDelivered(id)
                DiagnosticsLog.log("command \(id.prefix(8)) saved result delivered")
            }
        }
        return record
    }

    static func prune() {
        guard let directory,
              let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        let cutoff = Date().addingTimeInterval(-24 * 60 * 60)
        for url in files {
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if modified < cutoff { try? FileManager.default.removeItem(at: url) }
        }
    }
}
