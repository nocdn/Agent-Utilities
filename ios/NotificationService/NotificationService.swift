import UserNotifications

/// Runs for every visible push from the server (`mutable-content`):
/// - `agent_message`: a notification an agent sent; shown as a communication notification with the bell avatar
///   (a green pin for the ones about places, the grey battery for battery triggers).
/// - `command`: an agent request the app couldn't answer silently (e.g. it was force-quit or iOS held back the
///   background push). The extension runs the command itself, reports the result to the server and turns the
///   notification into a short receipt ("Reminder added · “Buy milk”"). If it needs a permission only the app
///   can ask for, the notification asks the owner to tap it instead. Reminders carry the orange list avatar.
/// - `app_install`: an app an agent built is ready to install, with the yellow avatar; tapping it opens iOS's prompt.
/// - `location_request`: shown as sent, with the green location avatar; locations come from the app.
/// - `location_read`: an agent read a location the server already had (Settings → Location access); same avatar.
/// - `battery_read`: the same for the battery level (Settings → Battery checks), with the grey battery avatar.
final class NotificationService: UNNotificationServiceExtension {
    /// Threads of the server's own trigger notifications (an arrival, or a low battery, the assistant couldn't be told about).
    private static let triggerAvatars: [String: CommunicationStyle.Avatar] = ["place-triggers": .location, "battery-triggers": .battery, "app-installs": .install]

    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallback: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        lock.withLock {
            self.contentHandler = contentHandler
            self.fallback = request.content
        }
        let content = request.content
        let identifier = request.identifier
        Task {
            await CommandExecutor.clearReadNotifications()
            let result = await Self.process(content)
            self.deliver(result)
            // Reads shouldn't leave anything behind. The notification only exists once it's delivered, so
            // remove it shortly after (the next extension run or app launch clears any that survive).
            if result.threadIdentifier == CommandExecutor.readsThread {
                try? await Task.sleep(for: .milliseconds(800))
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [identifier])
            }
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
            DiagnosticsLog.log("agent message “\(original.title)”")
            let avatar = triggerAvatars[original.threadIdentifier] ?? .bell
            // iOS shows the sender in place of the title, so the title has to be the sender or it's lost.
            return await CommunicationStyle.apply(to: original, sender: original.title, avatar: avatar)

        case "agent_prompt":
            let sender = (info["sender"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? original.title
            let promptId = (info["prompt_id"] as? String)?.prefix(12) ?? "-"
            let count = (info["options"] as? [[String: Any]])?.count ?? 0
            DiagnosticsLog.log("agent prompt \(promptId) (\(count) options)")
            let base = (original.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
            if base.categoryIdentifier.isEmpty {
                base.categoryIdentifier = NotificationPromptPayload.categoryIdentifier
            }
            return await CommunicationStyle.apply(to: base, sender: sender)

        case "media_proxy":
            DiagnosticsLog.log("download proxy invitation")
            return await CommunicationStyle.apply(to: original, sender: original.title, avatar: .download)

        case "app_install":
            DiagnosticsLog.log("app install \((info["build_id"] as? String)?.prefix(6) ?? "-")")
            return await CommunicationStyle.apply(to: original, sender: original.title, avatar: .install)

        case "location_request", "location_read":
            return await CommunicationStyle.apply(to: original, sender: original.title, avatar: .location)

        case "battery_read":
            return await CommunicationStyle.apply(to: original, sender: original.title, avatar: .battery)

        case "command":
            let content = (original.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
            if let outcome = await runCommand(info) {
                content.title = outcome.summary.title
                content.body = outcome.summary.body
                if outcome.needsUser {
                    // Even a read needs the owner now: make it a real alert. Asking to unlock the phone isn't worth
                    // breaking through a Focus: an agent may be reading a morning summary while they sleep.
                    if outcome.locked { await CommandExecutor.clearNotifications(thread: HealthReader.unlockThread) }
                    content.threadIdentifier = outcome.locked ? HealthReader.unlockThread : "agent-requests"
                    content.interruptionLevel = outcome.locked ? .active : .timeSensitive
                    content.sound = .default
                } else if outcome.ranHere, let command = info["command"] as? String,
                          let thread = CommandExecutor.receiptThread(command, params: info["params"] as? [String: Any] ?? [:]) {
                    // The owner wants to know about this read: keep it (the newest one only) instead of removing it.
                    await CommandExecutor.clearNotifications(thread: thread)
                    content.threadIdentifier = thread
                    content.interruptionLevel = .active
                }
            }
            // Reads are removed again right away, so they don't need an avatar.
            guard content.threadIdentifier != CommandExecutor.readsThread,
                  let avatar = (info["command"] as? String).flatMap(CommunicationStyle.Avatar.command) else { return content }
            return await CommunicationStyle.apply(to: content, sender: content.title, avatar: avatar)

        default:
            return original
        }
    }

    /// Returns the notification text to show, whether the owner must act and whether the command ran here (otherwise
    /// the app ran it, and posts its own receipt), or nil to keep the server's text.
    private static func runCommand(_ info: [AnyHashable: Any]) async -> (summary: RequestClaims.Summary, needsUser: Bool, ranHere: Bool, locked: Bool)? {
        guard let id = info["requestId"] as? String, let command = info["command"] as? String else { return nil }
        guard let params = info["params"] as? [String: Any] else {
            // Parameters too large for a push: the app fetches them when the owner taps.
            return nil
        }
        if RequestClaims.claim(id) == false {
            // The app is already on it (or finished); show what it did.
            DiagnosticsLog.log("command \(id.prefix(8)) \(command) claimed by the app")
            let isRead = CommandExecutor.readOnly.contains(command)
            if let saved = await RequestClaims.deliverSaved(id, waiting: isRead ? 1.5 : 8) { return (saved.summary, false, false, false) }
            // iOS may have suspended the app halfway. A change must never run twice, but a read can.
            guard isRead else { return nil }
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
            DiagnosticsLog.log("command \(id.prefix(8)) done delivered=\(delivered) peak=\(DiagnosticsLog.peakMemory)")
            return (summary, false, true, false)
        } catch {
            let failure = CommandError.wrap(error)
            let locked = failure.code == HealthAccess.locked.code && AppSettings.notifyOnHealthRequest
            if failure.code == "permission_needed" || locked {
                // Only the app can show the permission prompt, and only an unlocked phone can read Health: hand the
                // request back and ask the owner to tap.
                RequestClaims.release(id)
                await DeviceAPI.post(["type": "request_state", "requestId": id, "state": "awaiting_user", "code": failure.code, "message": failure.message])
                DiagnosticsLog.log("command \(id.prefix(8)) needs \(locked ? "unlocking" : failure.feature ?? "permission")")
                return (CommandExecutor.prompt(command, params: params, error: failure), true, true, locked)
            }
            let summary = RequestClaims.Summary(title: "Agent request failed", body: failure.message)
            let message: [String: Any] = ["type": "command_result", "requestId": id, "ok": false, "error": ["code": failure.code, "message": failure.message]]
            RequestClaims.finish(id, summary: summary, message: message)
            if await DeviceAPI.post(message, attempts: 3) { RequestClaims.markDelivered(id) }
            DiagnosticsLog.log("command \(id.prefix(8)) failed: \(failure.code)")
            return (summary, false, true, false)
        }
    }
}
