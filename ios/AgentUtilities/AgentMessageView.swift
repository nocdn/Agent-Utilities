import SwiftUI
import UserNotifications

/// A notification an agent sent with `send_notification`, opened from the notification.
struct AgentMessage: Identifiable {
    let id: String
    let title: String
    let subtitle: String
    let body: String
    let url: URL?
    let date: Date
    let prompt: NotificationPromptPayload?

    init?(_ notification: UNNotification) {
        let content = notification.request.content
        let kind = content.userInfo["kind"] as? String
        guard kind == "agent_message" || kind == "agent_prompt" else { return nil }
        id = notification.request.identifier
        // Communication notifications replace the title with the sender name, so prefer the original fields.
        title = (content.userInfo["sender"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? content.title
        subtitle = content.subtitle
        body = content.body
        url = (content.userInfo["url"] as? String).flatMap(URL.init(string:))
        date = notification.date
        prompt = kind == "agent_prompt" ? NotificationPromptPayload(userInfo: content.userInfo) : nil
    }
}

/// Holds the message whose notification was just tapped, so the UI can show it in a sheet.
@MainActor
final class AgentMessageCenter: ObservableObject {
    static let shared = AgentMessageCenter()
    @Published var message: AgentMessage?
}

struct AgentMessageView: View {
    let message: AgentMessage
    /// A touch larger than body text (17 pt), and still following Dynamic Type.
    @ScaledMetric(relativeTo: .body) private var bodySize: CGFloat = 18
    @State private var answered: PromptResponseStore.Record?
    @State private var submittingOptionID: String?

    var body: some View {
        // No toolbar: the sheet is dismissed by dragging it down or tapping outside it.
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(message.title)
                    .font(.title2.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                if message.subtitle.isEmpty == false {
                    Text(message.subtitle)
                        .font(.headline)
                }
                Text(message.body)
                    .font(.system(size: bodySize))
                    .textSelection(.enabled)
                if let url = message.url {
                    Link(url.absoluteString, destination: url)
                }
                if let prompt = message.prompt {
                    promptSection(prompt)
                        .padding(.top, 8)
                }
                Text("Notification at \(message.date.formatted(.dateTime.weekday().day().month().hour().minute()))")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.top, 4)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 22)
            .padding(.top, 28)
            .padding(.bottom, 20)
        }
        .presentationDetents([.medium, .large])
        .onAppear {
            if let prompt = message.prompt {
                answered = PromptResponseStore.existing(prompt.promptId)
            }
        }
    }

    @ViewBuilder
    private func promptSection(_ prompt: NotificationPromptPayload) -> some View {
        if let record = answered {
            HStack(spacing: 8) {
                Image(systemName: record.action == "option" ? "checkmark.circle.fill" : "xmark.circle.fill")
                    .foregroundStyle(record.action == "option" ? Color.green : Color.secondary)
                if record.action == "option", let label = record.label {
                    Text("Answered: \(label)")
                        .font(.callout.weight(.medium))
                } else {
                    Text("Dismissed")
                        .font(.callout.weight(.medium))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
        } else if prompt.isExpired {
            Text("These options have expired.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.vertical, 4)
        } else {
            VStack(spacing: 10) {
                ForEach(prompt.options) { option in
                    Button(role: option.destructive ? .destructive : nil) {
                        choose(option, in: prompt)
                    } label: {
                        HStack {
                            Text(option.label)
                                .fontWeight(.medium)
                            Spacer()
                            if submittingOptionID == option.id {
                                ProgressView()
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
                    .disabled(submittingOptionID != nil)
                }
            }
        }
    }

    private func choose(_ option: NotificationPromptOption, in prompt: NotificationPromptPayload) {
        submittingOptionID = option.id
        Task {
            _ = await AgentConnection.shared.submitPromptResponse(
                promptId: prompt.promptId,
                action: "option",
                optionId: option.id,
                label: option.label
            )
            answered = PromptResponseStore.existing(prompt.promptId)
            submittingOptionID = nil
        }
    }
}

extension View {
    /// Presents tapped agent messages. Applied to every screen that can be frontmost; only the one that is
    /// enabled presents, so the sheet also appears on top of Settings.
    func agentMessageSheet(isEnabled: Bool) -> some View {
        modifier(AgentMessageSheet(isEnabled: isEnabled))
    }
}

private struct AgentMessageSheet: ViewModifier {
    let isEnabled: Bool
    @ObservedObject private var center = AgentMessageCenter.shared

    func body(content: Content) -> some View {
        content.sheet(item: Binding(
            get: { isEnabled ? center.message : nil },
            set: { if $0 == nil, isEnabled { center.message = nil } }
        )) { message in
            AgentMessageView(message: message)
        }
    }
}
