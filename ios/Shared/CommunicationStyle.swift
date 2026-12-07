import Intents
import UserNotifications

/// Turns a notification into an iOS communication notification: the round bell avatar on the left with the
/// app icon as a small badge, like a message from a person in Signal or Messages.
enum CommunicationStyle {
    /// Avatars are bundled in both the application and its notification extension.
    enum Avatar: String { case bell, download }

    private static func load(_ avatar: Avatar) -> INImage? {
        Bundle.main.url(forResource: avatar.rawValue, withExtension: "png")
            .flatMap { try? Data(contentsOf: $0) }
            .map { INImage(imageData: $0) }
    }

    static func apply(to content: UNNotificationContent, sender name: String, avatar: Avatar = .bell) async -> UNNotificationContent {
        let displayName = name.isEmpty ? "Agent" : name
        let image = load(avatar)
        let identifier = (avatar == .bell ? "agent:" : "download:") + displayName
        let sender = INPerson(
            personHandle: INPersonHandle(value: identifier, type: .unknown),
            nameComponents: nil,
            displayName: displayName,
            image: image,
            contactIdentifier: nil,
            customIdentifier: identifier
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
