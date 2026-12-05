import UserNotifications

enum Notifier {
    static let requestCategory = "LOCATION_REQUEST"

    @discardableResult
    static func requestAuthorization() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
    }

    static func isAuthorized() async -> Bool {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
    }

    /// Asks the user to open the app so a waiting agent request can be answered.
    static func postApprovalNeeded(requestID: String, reason: String) {
        let content = UNMutableNotificationContent()
        content.title = "Location requested"
        content.body = "An agent wants your current location. \(reason)"
        content.sound = .default
        content.categoryIdentifier = requestCategory
        content.threadIdentifier = "location-requests"
        content.interruptionLevel = .timeSensitive
        content.userInfo = ["requestId": requestID, "kind": "location_request"]
        post(content, id: "location-request")
    }

    /// Informational notice that an agent just read the location.
    static func postShared(address: String?) {
        let content = UNMutableNotificationContent()
        content.title = "Location shared"
        content.body = address.map { "An agent received your location: \($0)." } ?? "An agent received your current location."
        content.threadIdentifier = "location-shared"
        post(content, id: "location-shared")
    }

    static func clearApprovalNotifications() {
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: ["location-request"])
        center.getDeliveredNotifications { notifications in
            let ids = notifications
                .filter { $0.request.content.threadIdentifier == "location-requests" }
                .map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
    }

    private static func post(_ content: UNMutableNotificationContent, id: String) {
        let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
