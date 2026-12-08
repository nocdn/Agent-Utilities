import UIKit
import UserNotifications
import UserNotificationsUI

/// Populates dynamic native action buttons (`extensionContext?.notificationActions`) whenever the user holds
/// (long-presses) an interactive agent notification (`category: agent_prompt`).
///
/// The custom view stays collapsed (`preferredContentSize = .zero`) with `UNNotificationExtensionDefaultContentHidden = false`,
/// so iOS renders its own native expanded notification card (including the communication avatar, title, subtitle and full body)
/// directly above the dynamic action menu.
final class NotificationViewController: UIViewController, UNNotificationContentExtension {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        preferredContentSize = .zero
    }

    func didReceive(_ notification: UNNotification) {
        preferredContentSize = .zero
        let userInfo = notification.request.content.userInfo
        guard let prompt = NotificationPromptPayload(userInfo: userInfo) else {
            extensionContext?.notificationActions = []
            return
        }
        if prompt.isExpired || PromptResponseStore.existing(prompt.promptId) != nil {
            extensionContext?.notificationActions = []
            return
        }
        extensionContext?.notificationActions = prompt.options.map { $0.makeNotificationAction() }
        DiagnosticsLog.log("prompt \(prompt.promptId.prefix(12)) expanded with \(prompt.options.count) actions")
    }

    func didReceive(_ response: UNNotificationResponse, completionHandler completion: @escaping (UNNotificationContentExtensionResponseOption) -> Void) {
        let userInfo = response.notification.request.content.userInfo
        if let prompt = NotificationPromptPayload(userInfo: userInfo),
           let option = prompt.options.first(where: { $0.id == response.actionIdentifier }) {
            // Persist immediately in the shared App Group container, then forward to the main app
            // so the banner dismisses right away and the app sends the choice in the background.
            PromptResponseStore.record(
                promptId: prompt.promptId,
                action: "option",
                optionId: option.id,
                label: option.label
            )
            DiagnosticsLog.log("prompt \(prompt.promptId.prefix(12)) selected \(option.id) in menu")
        }
        completion(.dismissAndForwardAction)
    }
}
