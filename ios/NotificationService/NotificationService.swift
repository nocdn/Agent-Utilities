import UserNotifications

/// Runs for every visible push from the server (`mutable-content`):
/// - `agent_message`: a notification an agent sent; shown as a communication notification with the bell avatar
///   (the only kind that gets it; everything else keeps the plain app icon).
/// - `command`: an agent request the app couldn't answer silently (e.g. it was force-quit or iOS held back the
///   background push). The extension runs the command itself, reports the result to the server and turns the
///   notification into a short receipt ("Reminder added · “Buy milk”"). If it needs a permission only the app
///   can ask for, the notification asks the owner to tap it instead.
/// - `location_request`: shown as sent; locations come from the app.
final class NotificationService: UNNotificationServiceExtension {
    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallback: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock {
            self.contentHandler = contentHandler
            self.fallback = request.content
        }
        let content = request.content
        Task {
            let result = await Self.process(content)
            self.deliver(result)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        DiagnosticsLog.log("extension time expired")
        lock.withLock { fallback }.map(deliver)
    }

    private func deliver(_ content: UNNotificationContent) {
        let handler: ((UNNotificationContent) -> Void)? = lock.withLock {
            defer { contentHandler = nil }
            return contentHandler
        }
        handler?(content)
    }

    private static func process(_ original: UNNotificationContent) async -> UNNotificationContent {
        let info = original.userInfo
        switch info["kind"] as? String {
        case "agent_message":
            let sender = (info["sender"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? original.title
            DiagnosticsLog.log("agent message “\(original.title)”")
            return await CommunicationStyle.apply(to: original, sender: sender)

        case "command":
            let content = (original.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
            if let summary = await runCommand(info) {
                content.title = summary.title
                content.body = summary.body
            }
            // Receipts and prompts keep the plain app icon; the bell avatar is only for agent messages.
            return content

        default:
            return original
        }
    }

    /// Returns the notification text to show, or nil to keep the server's.
    private static func runCommand(_ info: [AnyHashable: Any]) async -> RequestClaims.Summary? {
        guard let id = info["requestId"] as? String, let command = info["command"] as? String else { return nil }
        guard let params = info["params"] as? [String: Any] else {
            // Parameters too large for a push: the app fetches them when the owner taps.
            return nil
        }
        guard RequestClaims.claim(id) else {
            // The app is already on it (or finished); show what it did.
            DiagnosticsLog.log("command \(id.prefix(8)) \(command) claimed by the app")
            return await RequestClaims.deliverSaved(id, waiting: 8)?.summary
        }
        DiagnosticsLog.log("command \(id.prefix(8)) \(command) running in extension")
        await DeviceAPI.post(["type": "request_state", "requestId": id, "state": "running"])
        do {
            let result = try await CommandExecutor.run(command, params: params, interactive: false)
            let summary = CommandExecutor.summary(command, params: params, result: result)
            let message: [String: Any] = ["type": "command_result", "requestId": id, "ok": true, "result": result]
            RequestClaims.finish(id, summary: summary, message: message)
            let delivered = await DeviceAPI.post(message, attempts: 3)
            if delivered { RequestClaims.markDelivered(id) }
            DiagnosticsLog.log("command \(id.prefix(8)) done delivered=\(delivered)")
            return summary
        } catch {
            let failure = CommandError.wrap(error)
            if failure.code == "permission_needed" {
                // Only the app can show the permission prompt: hand the request back and ask the owner to tap.
                RequestClaims.release(id)
                await DeviceAPI.post(["type": "request_state", "requestId": id, "state": "awaiting_user", "message": failure.message])
                DiagnosticsLog.log("command \(id.prefix(8)) needs \(failure.feature ?? "permission")")
                return CommandExecutor.prompt(command, params: params, error: failure)
            }
            let summary = RequestClaims.Summary(title: "Agent request failed", body: failure.message)
            let message: [String: Any] = ["type": "command_result", "requestId": id, "ok": false, "error": ["code": failure.code, "message": failure.message]]
            RequestClaims.finish(id, summary: summary, message: message)
            if await DeviceAPI.post(message, attempts: 3) { RequestClaims.markDelivered(id) }
            DiagnosticsLog.log("command \(id.prefix(8)) failed: \(failure.code)")
            return summary
        }
    }
}
