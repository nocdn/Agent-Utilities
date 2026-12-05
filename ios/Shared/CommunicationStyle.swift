import Intents
import UserNotifications

/// Turns a notification into an iOS communication notification: the round bell avatar on the left with the
/// app icon as a small badge, like a message from a person in Signal or Messages.
enum CommunicationStyle {
    /// Bundled avatars (pastel purple circle, darker purple bell).
    static let avatars = ["bell-a", "bell-b"]
    static let defaultAvatar = "bell-a"

    static func apply(to content: UNNotificationContent, sender name: String, avatar: String? = nil) async -> UNNotificationContent {
        let file = avatar.flatMap { avatars.contains($0) ? $0 : nil } ?? defaultAvatar
        let image = Bundle.main.url(forResource: file, withExtension: "png")
            .flatMap { try? Data(contentsOf: $0) }
            .map { INImage(imageData: $0) }
        let displayName = name.isEmpty ? "Agent" : name
        let sender = INPerson(
            personHandle: INPersonHandle(value: "agent:\(displayName)", type: .unknown),
            nameComponents: nil,
            displayName: displayName,
            image: image,
            contactIdentifier: nil,
            customIdentifier: "agent:\(displayName)"
        )
        let conversation = content.threadIdentifier.isEmpty ? "agent" : content.threadIdentifier
        let intent = INSendMessageIntent(
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            content: content.body,
            speakableGroupName: nil,
            conversationIdentifier: conversation,
            serviceName: nil,
            sender: sender,
            attachments: nil
        )
        intent.setImage(image, forParameterNamed: \.sender)
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        do {
            try await interaction.donate()
        } catch {
            DiagnosticsLog.log("intent donation failed: \(error.localizedDescription)")
        }
        do {
            return try content.updating(from: intent)
        } catch {
            DiagnosticsLog.log("communication style failed: \(error.localizedDescription)")
            return content
        }
    }
}
