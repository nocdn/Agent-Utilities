import Intents
import UserNotifications

/// Turns a notification into an iOS communication notification: a round avatar (a purple bell for agent messages,
/// a green pin for location and places, an orange list for reminders, a grey battery, a pink heart for health, a blue cloud for downloads,
/// a yellow arrow for apps to install) on the left with the app icon as a small badge, like a message from a person in Signal or Messages.
enum CommunicationStyle {
    /// Avatars are bundled in both the application and its notification extension.
    enum Avatar: String {
        case bell, download, location, reminder, battery, health, install

        /// Keeps senders with different avatars apart, so iOS never reuses one's image for another.
        var senderPrefix: String { self == .bell ? "agent" : rawValue }

        /// The avatar for a command's receipt or permission prompt; nil keeps the plain app icon.
        static func command(_ name: String) -> Avatar? {
            if CommandExecutor.batteryReads.contains(name) { return .battery }
            if HealthReader.commands.contains(name) { return .health }
            return name.contains("reminder") ? .reminder : nil
        }
    }

    private static func load(_ avatar: Avatar) -> INImage? {
        Bundle.main.url(forResource: avatar.rawValue, withExtension: "png")
            .flatMap { try? Data(contentsOf: $0) }
            .map { INImage(imageData: $0) }
    }

    static func apply(to content: UNNotificationContent, sender name: String, avatar: Avatar = .bell) async -> UNNotificationContent {
        let displayName = name.isEmpty ? "Agent" : name
        let image = load(avatar)
        let identifier = "\(avatar.senderPrefix):\(displayName)"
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
