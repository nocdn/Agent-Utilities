import Foundation

/// An app an agent built for this iPhone, kept on the server so it can be installed over the air.
struct AppBuild: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let bundleId: String
    let version: String
    let build: String
    let size: Int
    let notes: String?
    let sentAt: Date
    let hasIcon: Bool?
    /// waiting_for_user | opened | installing | interrupted
    let state: String

    var versionLabel: String { version == build ? version : "\(version) (\(build))" }
}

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

    /// Posts one device message and returns the server's JSON answer (the welcome, for a hello).
    static func postReply(_ message: [String: Any]) async -> [String: Any]? {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false else { return nil }
        var payload = message
        payload["deviceId"] = AppSettings.deviceID
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
        var request = URLRequest(url: base.appending(path: "api/device/messages"))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = body
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else {
            DiagnosticsLog.log("HTTP send failed: \(message["type"] as? String ?? "?")")
            return nil
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    enum BatchResult {
        /// The server took the batch; `rejected` items were invalid and won't be retried.
        case delivered(rejected: Int)
        /// The server doesn't know this device yet (its hello hasn't arrived): say hello, then send again.
        case unknownDevice
        case failed(String)
    }

    /// Posts several device messages at once (queued location history). The server answers each one.
    static func postBatch(_ messages: [[String: Any]]) async -> BatchResult {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false else { return .failed("server not configured") }
        let payload = messages.map { message -> [String: Any] in
            var message = message
            message["deviceId"] = AppSettings.deviceID
            return message
        }
        guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return .failed("couldn't encode the batch") }
        var request = URLRequest(url: base.appending(path: "api/device/messages"))
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = body
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { return .failed("HTTP \(status)") }
            let results = (try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]) ?? []
            let rejected = results.filter { $0["ok"] as? Bool == false }
            if rejected.isEmpty == false, rejected.allSatisfy({ $0["error"] as? String == "Unknown device" }) { return .unknownDevice }
            return .delivered(rejected: rejected.count)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    /// Deletes this device's location history on the server. Returns how many points and visits went.
    static func deleteHistory() async throws -> (points: Int, visits: Int) {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false else { throw URLError(.badURL) }
        var request = URLRequest(url: base.appending(path: "api/device/history/delete"))
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["deviceId": AppSettings.deviceID])
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let deleted = json["deleted"] as? [String: Any] else { throw URLError(.badServerResponse) }
        return (deleted["points"] as? Int ?? 0, deleted["visits"] as? Int ?? 0)
    }

    /// Apps agents sent for this iPhone, newest first.
    static func builds(timeout: TimeInterval = 15) async throws -> [AppBuild] {
        guard let url = buildsURL() else { throw URLError(.badURL) }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            return try Date(text, strategy: .iso8601.year().month().day().time(includingFractionalSeconds: true))
        }
        return try decoder.decode([String: [AppBuild]].self, from: data)["builds"] ?? []
    }

    static func deleteBuild(_ id: String) async {
        guard let url = buildsURL(id: id) else { return }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.httpMethod = "DELETE"
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        _ = try? await URLSession.shared.data(for: request)
    }

    private static func buildsURL(id: String? = nil) -> URL? {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false else { return nil }
        var query = [URLQueryItem(name: "deviceId", value: AppSettings.deviceID)]
        if let id { query.append(URLQueryItem(name: "id", value: id)) }
        return base.appending(path: "api/device/builds").appending(queryItems: query)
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
        // Only kept in case the answer had to be sent again: it can hold health data, contacts or reminders.
        record.message = nil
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
