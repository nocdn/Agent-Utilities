import Foundation
import UserNotifications

/// A single choice attached to an interactive agent notification (`send_notification` with `options`).
struct NotificationPromptOption: Identifiable, Hashable, Codable {
    let id: String
    let label: String
    let destructive: Bool
    let requireUnlock: Bool

    init(id: String, label: String, destructive: Bool = false, requireUnlock: Bool = true) {
        self.id = id
        self.label = label
        self.destructive = destructive
        self.requireUnlock = destructive ? true : requireUnlock
    }

    init?(dictionary: [String: Any]) {
        guard let rawId = dictionary["id"] as? String,
              let rawLabel = dictionary["label"] as? String else { return nil }
        let id = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard id.isEmpty == false, label.isEmpty == false else { return nil }
        let destructive = dictionary["destructive"] as? Bool ?? false
        let unlock = dictionary["unlock"] as? Bool ?? true
        self.init(id: id, label: label, destructive: destructive, requireUnlock: unlock)
    }

    /// Native iOS action button for the expanded notification menu (runs in the background without opening the app).
    func makeNotificationAction() -> UNNotificationAction {
        var options: UNNotificationActionOptions = []
        if requireUnlock || destructive { options.insert(.authenticationRequired) }
        if destructive { options.insert(.destructive) }
        return UNNotificationAction(identifier: id, title: label, options: options)
    }
}

/// Interactive prompt metadata extracted from a notification's `userInfo`.
struct NotificationPromptPayload {
    static let categoryIdentifier = "agent_prompt"
    static let maxOptions = 10

    let promptId: String
    let options: [NotificationPromptOption]
    let expiresAt: Date?

    var isExpired: Bool {
        guard let expiresAt else { return false }
        return Date() >= expiresAt
    }

    init?(userInfo: [AnyHashable: Any]) {
        guard let rawId = userInfo["prompt_id"] as? String else { return nil }
        let promptId = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard promptId.isEmpty == false else { return nil }
        guard let rawOptions = userInfo["options"] as? [[String: Any]] else { return nil }
        var seen = Set<String>()
        let parsed = rawOptions.compactMap(NotificationPromptOption.init(dictionary:)).filter { seen.insert($0.id).inserted }
        guard parsed.count >= 2 else { return nil }
        self.promptId = promptId
        self.options = Array(parsed.prefix(Self.maxOptions))
        if let rawExpires = userInfo["expires_at"] as? String {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            self.expiresAt = formatter.date(from: rawExpires) ?? ISO8601DateFormatter().date(from: rawExpires)
        } else {
            self.expiresAt = nil
        }
    }
}

/// Durable, App-Group-shared store for interactive notification responses.
/// Shared between the main app and the NotificationContent extension so answers are never lost offline
/// and already-answered prompts cannot be answered twice.
enum PromptResponseStore {
    struct Record: Codable, Equatable {
        let promptId: String
        /// "option" or "dismiss"
        let action: String
        let optionId: String?
        let label: String?
        let respondedAt: String
        var delivered: Bool
    }

    private static let queue = DispatchQueue(label: "bartoszbak.org.agent-utilities.prompt-responses")

    private static let directory: URL? = {
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier) else { return nil }
        let url = container.appending(path: "Library/PromptResponses")
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }()

    private static func file(for promptId: String) -> URL? {
        let safe = promptId.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
        guard safe.isEmpty == false else { return nil }
        return directory?.appending(path: "\(safe).json")
    }

    static func existing(_ promptId: String) -> Record? {
        queue.sync { readUnlocked(promptId) }
    }

    /// Persists the first response for `promptId`. Subsequent calls return the original record unchanged.
    @discardableResult
    static func record(promptId: String, action: String, optionId: String?, label: String?) -> Record {
        queue.sync {
            if let prior = readUnlocked(promptId) { return prior }
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let entry = Record(
                promptId: promptId,
                action: action,
                optionId: optionId,
                label: label,
                respondedAt: formatter.string(from: Date()),
                delivered: false
            )
            writeUnlocked(entry)
            return entry
        }
    }

    /// Sends one saved response to the backend and marks it delivered on acknowledgement or permanent rejection.
    @discardableResult
    static func deliver(_ promptId: String, attempts: Int = 3) async -> Bool {
        guard let entry = existing(promptId) else { return false }
        if entry.delivered { return true }
        var message: [String: Any] = [
            "type": "notification_response",
            "promptId": entry.promptId,
            "action": entry.action,
            "respondedAt": entry.respondedAt,
        ]
        if let optionId = entry.optionId { message["optionId"] = optionId }

        for attempt in 1...max(attempts, 1) {
            if let reply = await DeviceAPI.postReply(message) {
                let ok = reply["ok"] as? Bool ?? false
                let error = reply["error"] as? String ?? ""
                // Mark delivered on success or on permanent server-side rejections (expired/unknown/duplicate).
                let permanent = ok || error == "Prompt expired" || error == "Unknown prompt" || error == "Unknown option"
                if permanent {
                    markDelivered(promptId)
                    DiagnosticsLog.log("prompt \(promptId.prefix(12)) response delivered ok=\(ok)\(error.isEmpty ? "" : " (\(error))")")
                    return ok
                }
            }
            if attempt < attempts {
                try? await Task.sleep(for: .seconds(Double(attempt)))
            }
        }
        DiagnosticsLog.log("prompt \(promptId.prefix(12)) response queued for retry")
        return false
    }

    /// Flushes any queued responses that failed while offline, and prunes records older than 7 days.
    static func flushPending() async {
        let pendingIds: [String] = queue.sync {
            guard let directory,
                  let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey]) else {
                return []
            }
            let cutoff = Date().addingTimeInterval(-7 * 24 * 60 * 60)
            var ids: [String] = []
            for url in files where url.pathExtension == "json" {
                let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if let data = try? Data(contentsOf: url),
                   let record = try? JSONDecoder().decode(Record.self, from: data) {
                    if record.delivered == false {
                        ids.append(record.promptId)
                    } else if modified < cutoff {
                        try? FileManager.default.removeItem(at: url)
                    }
                } else if modified < cutoff {
                    try? FileManager.default.removeItem(at: url)
                }
            }
            return ids
        }
        for id in pendingIds {
            _ = await deliver(id, attempts: 2)
        }
    }

    private static func markDelivered(_ promptId: String) {
        queue.sync {
            guard var entry = readUnlocked(promptId) else { return }
            entry.delivered = true
            writeUnlocked(entry)
        }
    }

    private static func readUnlocked(_ promptId: String) -> Record? {
        guard let url = file(for: promptId),
              let data = try? Data(contentsOf: url),
              data.isEmpty == false else { return nil }
        return try? JSONDecoder().decode(Record.self, from: data)
    }

    private static func writeUnlocked(_ record: Record) {
        guard let url = file(for: record.promptId),
              let data = try? JSONEncoder().encode(record) else { return }
        try? data.write(to: url, options: .atomic)
    }
}
