import UserNotifications

enum Notifier {
    /// Registers notification categories used by the app (including `.customDismissAction` on `agent_prompt`
    /// so clearing an interactive prompt notifies the agent; the actual per-prompt buttons are supplied
    /// dynamically by the `NotificationContent` extension when the notification is expanded).
    static func registerCategories() {
        let promptCategory = UNNotificationCategory(
            identifier: NotificationPromptPayload.categoryIdentifier,
            actions: [],
            intentIdentifiers: [],
            options: [.customDismissAction]
        )
        UNUserNotificationCenter.current().setNotificationCategories([promptCategory])
    }
    @discardableResult
    static func requestAuthorization() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    static func isAuthorized() async -> Bool {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
    }

    /// Identifier shared with the server's fallback push for the same request (its `apns-collapse-id`),
    /// so the app's own notification replaces it instead of adding a second one.
    static func identifier(for requestID: String) -> String { String("request-\(requestID)".prefix(64)) }

    /// Asks the user to open the app so a waiting location request can be answered.
    static func postApprovalNeeded(requestID: String, reason: String) async {
        let content = UNMutableNotificationContent()
        content.title = "Location requested"
        content.body = "An agent wants your current location. \(reason)"
        content.sound = .default
        content.threadIdentifier = "location-requests"
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["requestId": requestID, "kind": "location_request"]
        await post(content, id: identifier(for: requestID), avatar: .location)
    }

    /// Asks the user to open the app so a waiting command can get the permission it needs.
    static func postCommandPrompt(requestID: String, command: String, text: RequestClaims.Summary) async {
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.sound = .default
        content.threadIdentifier = "agent-requests"
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["requestId": requestID, "kind": "command"]
        await post(content, id: identifier(for: requestID), avatar: .command(command))
    }

    /// Asks the owner to unlock the phone so a waiting Health request can be answered. The notification extension usually
    /// shows this itself (as the request's own push), so it's given a moment first: one alert, not two.
    static func postUnlockPrompt(requestID: String, command: String, text: RequestClaims.Summary) async {
        try? await Task.sleep(for: .seconds(2))
        let id = identifier(for: requestID)
        guard await UNUserNotificationCenter.current().deliveredNotifications().contains(where: { $0.request.identifier == id }) == false else { return }
        await CommandExecutor.clearNotifications(thread: HealthReader.unlockThread)
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.sound = .default
        content.threadIdentifier = HealthReader.unlockThread
        content.userInfo = ["requestId": requestID, "kind": "command"]
        await post(content, id: id, avatar: .command(command))
    }

    /// Informational receipt after an agent changed something (Settings → Reminder changes).
    static func postReceipt(_ text: RequestClaims.Summary, command: String, thread: String) async {
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.threadIdentifier = thread
        await post(content, id: "receipt-\(thread)", avatar: .command(command))
    }

    /// Receipt after an agent received the location (Settings → Location access).
    static func postShared(address: String?) async {
        let content = UNMutableNotificationContent()
        content.title = "Location shared"
        content.body = address.map { "An agent received your location: \($0)." } ?? "An agent received your current location."
        content.threadIdentifier = "location-shared"
        await post(content, id: "receipt-location-shared", avatar: .location)
    }

    static func clearRequestNotification(_ requestID: String) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [identifier(for: requestID)])
    }

    static func clearPromptNotification(_ promptID: String) {
        let center = UNUserNotificationCenter.current()
        let collapseId = String("prompt-\(promptID)".prefix(64))
        center.removeDeliveredNotifications(withIdentifiers: [collapseId])
        center.getDeliveredNotifications { notifications in
            let ids = notifications
                .filter { $0.request.content.userInfo["prompt_id"] as? String == promptID }
                .map(\.request.identifier)
            if ids.isEmpty == false {
                center.removeDeliveredNotifications(withIdentifiers: ids)
            }
        }
    }

    static func clearApprovalNotifications() {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { notifications in
            let ids = notifications
                .filter { $0.request.content.threadIdentifier == "location-requests" }
                .map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    private static func post(_ content: UNNotificationContent, id: String, avatar: CommunicationStyle.Avatar?) async {
        var styled = content
        if let avatar { styled = await CommunicationStyle.apply(to: content, sender: content.title, avatar: avatar) }
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: styled, trigger: nil))
    }
}
