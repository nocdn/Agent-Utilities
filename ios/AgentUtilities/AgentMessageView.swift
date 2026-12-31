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
    /// The app build this message is about, with a button to install it.
    let buildID: String?

    init(
        id: String,
        title: String,
        subtitle: String = "",
        body: String,
        url: URL? = nil,
        date: Date = Date(),
        prompt: NotificationPromptPayload? = nil,
        buildID: String? = nil
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.body = body
        self.url = url
        self.date = date
        self.prompt = prompt
        self.buildID = buildID
    }

    init?(_ notification: UNNotification) {
        let content = notification.request.content
        let kind = content.userInfo["kind"] as? String
        guard kind == "agent_message" || kind == "agent_prompt" || kind == "app_install" else { return nil }
        id = notification.request.identifier
        // Communication notifications replace the title with the sender name, so prefer the original fields.
        title = (content.userInfo["sender"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? content.title
        subtitle = content.subtitle
        body = content.body
        url = (content.userInfo["url"] as? String).flatMap(URL.init(string:))
        date = notification.date
        prompt = kind == "agent_prompt" ? NotificationPromptPayload(userInfo: content.userInfo) : nil
        buildID = kind == "app_install" ? content.userInfo["build_id"] as? String : nil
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
            VStack(alignment: .leading, spacing: 10) {
                Text(message.title)
                    .font(.title2.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.vertical, 4)
                if message.subtitle.isEmpty == false {
                    Text(message.subtitle)
                        .font(.headline)
                }
                if message.body.isEmpty == false {
                    Text(message.body)
                        .font(.system(size: bodySize))
                        .textSelection(.enabled)
                        .padding(.bottom, 4)
                }
                if let url = message.url {
                    Link(url.absoluteString, destination: url)
                }
                datePill
                    .padding(.top, 2)
                if let prompt = message.prompt {
                    promptSection(prompt)
                        .padding(.top, 10)
                }
                if let buildID = message.buildID {
                    InstallStatus(id: buildID)
                        .padding(.top, 10)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 22)
            .padding(.top, 26)
            .padding(.bottom, 22)
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .onAppear {
            if let prompt = message.prompt {
                answered = PromptResponseStore.existing(prompt.promptId)
            }
        }
    }

    /// Light date pill right under the message, with tighter leading padding for the clock glyph and -1 pt optical alignment.
    private var datePill: some View {
        HStack(spacing: 4.5) {
            Image(systemName: "clock")
                .font(.caption2.weight(.medium))
            Text(message.date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute()))
                .font(.caption.weight(.medium))
        }
        .foregroundStyle(.secondary)
        .padding(.leading, 6.5)
        .padding(.trailing, 9.5)
        .padding(.vertical, 4)
        .background(Color(.tertiarySystemFill), in: Capsule())
        .offset(x: -1)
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
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .glassEffect(.regular, in: .capsule)
            .offset(x: -1)
        } else if prompt.isExpired {
            Text("These options have expired.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.vertical, 4)
        } else {
            GlassEffectContainer(spacing: 10) {
                PromptChipFlowLayout(spacing: 10) {
                    ForEach(prompt.options) { option in
                        Button {
                            choose(option, in: prompt)
                        } label: {
                            HStack(spacing: 6) {
                                if submittingOptionID == option.id {
                                    ProgressView().controlSize(.small)
                                }
                                Text(option.label)
                                    .font(.subheadline.weight(.semibold))
                                    .multilineTextAlignment(.center)
                            }
                            .foregroundStyle(option.destructive ? Color.red : Color.primary)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .glassEffect(
                            option.destructive ? .regular.tint(.red.opacity(0.14)).interactive() : .regular.interactive(),
                            in: .capsule
                        )
                        .disabled(submittingOptionID != nil)
                    }
                }
            }
            .offset(x: -1)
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

/// Wrapping horizontal layout for glass capsule chips.
private struct PromptChipFlowLayout: Layout {
    var spacing: CGFloat = 10

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let itemProposal = ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil)
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(itemProposal)
            if x > 0, x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
        return CGSize(width: maxWidth.isFinite ? maxWidth : x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let itemProposal = ProposedViewSize(width: bounds.width, height: nil)
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(itemProposal)
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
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
