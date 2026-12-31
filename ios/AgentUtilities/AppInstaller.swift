import SwiftUI
import UIKit

/// Opens iOS's own install prompt for a build, from its notification or the App Builds list. Only builds on the owner's
/// server can be installed: a notification names a build, never an address.
@MainActor
final class AppInstaller: ObservableObject {
    static let shared = AppInstaller()

    enum Progress: Equatable {
        /// Checking the build, or iOS is asking.
        case asking
        /// The owner tapped Install and iOS is downloading the app.
        case installing
        case failed(String)
    }

    @Published private(set) var progress: [String: Progress] = [:]

    func install(_ id: String) async {
        guard progress[id] != .asking else { return }
        guard let prompt = Self.promptURL(for: id) else {
            progress[id] = .failed("Apps can only be installed from a server with an https:// address. Check Settings → Server.")
            return
        }
        progress[id] = .asking
        DiagnosticsLog.log("install \(id.prefix(6)) opening")

        // For a build that's gone, iOS would only say it can't connect. If the server can't be asked, iOS can still try.
        var build: AppBuild?
        if let builds = try? await DeviceAPI.builds(timeout: 6) {
            build = builds.first { $0.id == id }
            guard build != nil else {
                DiagnosticsLog.log("install \(id.prefix(6)) not on the server")
                progress[id] = .failed("This build isn't on your server any more. Newer builds replace older ones, and they expire with their signature.")
                return
            }
        }

        // A tapped notification gets here before the app is on screen, and only an active app can open links.
        guard await wait(upTo: 10, until: { UIApplication.shared.applicationState == .active }),
              await UIApplication.shared.open(prompt) else {
            DiagnosticsLog.log("install \(id.prefix(6)) prompt didn't open")
            progress[id] = .failed("iOS couldn't open the install prompt. Try again.")
            return
        }

        DiagnosticsLog.log("install \(id.prefix(6)) prompt requested")

        // iOS asks in an alert over the app, which is inactive until the owner answers.
        guard await wait(upTo: 20, until: { UIApplication.shared.applicationState != .active }) else {
            DiagnosticsLog.log("install \(id.prefix(6)) no prompt appeared")
            progress[id] = nil
            return
        }
        guard await wait(upTo: 600, until: { UIApplication.shared.applicationState == .active }) else {
            progress[id] = nil
            return
        }
        if build?.bundleId == Bundle.main.bundleIdentifier {
            // iOS doesn't replace an app while it's on screen, so step aside for its own updates.
            DiagnosticsLog.log("install \(id.prefix(6)) updating this app, leaving the screen")
            progress[id] = nil
            UIControl().sendAction(#selector(URLSessionTask.suspend), to: UIApplication.shared, for: nil)
            return
        }
        // iOS doesn't say which button was tapped, but the server sees the download begin, usually within a second. After
        // Cancel the button is ready again once this gives up, so don't wait long.
        for _ in 0..<5 {
            if let state = try? await DeviceAPI.builds(timeout: 4).first(where: { $0.id == id })?.state, state == "installing" {
                DiagnosticsLog.log("install \(id.prefix(6)) downloading")
                progress[id] = .installing
                return
            }
            try? await Task.sleep(for: .seconds(1))
        }
        progress[id] = nil
    }

    /// The link that makes iOS offer an app, for a build on the configured server.
    static func promptURL(for id: String) -> URL? {
        guard id.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil,
              let server = AppSettings.serverURL, server.scheme?.lowercased() == "https",
              let manifest = server.appending(path: "builds/\(id)/manifest.plist").absoluteString
                .addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-._~"))) else { return nil }
        return URL(string: "itms-services://?action=download-manifest&url=\(manifest)")
    }

    private func wait(upTo seconds: Double, until condition: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while condition() == false {
            guard Date() < deadline else { return false }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return true
    }
}

/// The install button and what became of it, in a build's sheet and in the App Builds list.
struct InstallStatus: View {
    let id: String
    @ObservedObject private var installer = AppInstaller.shared

    var body: some View {
        switch installer.progress[id] {
        case .installing:
            Label("Installing. You'll find it on your Home Screen.", systemImage: "checkmark.circle.fill")
                .font(.callout.weight(.medium))
                .foregroundStyle(.secondary)
        case .failed(let message):
            VStack(alignment: .leading, spacing: 12) {
                Text(message)
                    .font(.callout)
                    .foregroundStyle(.orange)
                button("Try Again")
            }
        case .asking, nil:
            button("Install")
        }
    }

    private func button(_ title: String) -> some View {
        Button {
            Task { await installer.install(id) }
        } label: {
            HStack(spacing: 6) {
                if installer.progress[id] == .asking { ProgressView().controlSize(.small) }
                Text(title)
                    .font(.subheadline.weight(.semibold))
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
        .disabled(installer.progress[id] == .asking)
    }
}

/// Settings → App Builds: the builds agents sent, to install one that was missed or go back to an earlier one.
struct AppBuildsView: View {
    @State private var builds: [AppBuild]?
    @State private var failed = false
    @State private var selected: AppBuild?

    var body: some View {
        List {
            ForEach(builds ?? []) { build in
                Button {
                    selected = build
                } label: {
                    row(build)
                }
                .buttonStyle(.plain)
            }
            .onDelete { delete($0) }
        }
        .overlay {
            if builds == nil, failed {
                ContentUnavailableView("Can't Reach Your Server", systemImage: "wifi.exclamationmark", description: Text("Pull down to try again."))
            } else if builds == nil {
                ProgressView()
            } else if builds?.isEmpty == true {
                ContentUnavailableView("No App Builds", systemImage: "square.and.arrow.down", description: Text("Apps your agents build for this iPhone while it's away from the Mac appear here."))
            }
        }
        .navigationTitle("App Builds")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in Task { await load() } }
        .sheet(item: $selected) { build in
            AgentMessageView(message: AgentMessage(id: build.id, title: "\(build.name) \(build.versionLabel)", body: build.notes ?? "", date: build.sentAt, buildID: build.id))
        }
    }

    private func row(_ build: AppBuild) -> some View {
        HStack(spacing: 12) {
            AppIcon(build: build)
            VStack(alignment: .leading, spacing: 2) {
                Text(build.name)
                Text("\(build.versionLabel) · \(build.sentAt.formatted(.relative(presentation: .named)))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let notes = build.notes {
                    Text(notes)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }

    private func load() async {
        do {
            builds = try await DeviceAPI.builds()
            failed = false
        } catch {
            failed = true
        }
    }

    private func delete(_ offsets: IndexSet) {
        let removed = offsets.compactMap { builds?[$0] }
        builds?.remove(atOffsets: offsets)
        Task {
            for build in removed { await DeviceAPI.deleteBuild(build.id) }
            await load()
        }
    }
}

private struct AppIcon: View {
    let build: AppBuild

    var body: some View {
        AsyncImage(url: build.hasIcon == true ? AppSettings.serverURL?.appending(path: "builds/\(build.id)/icon.png") : nil) { image in
            image.resizable()
        } placeholder: {
            Image(systemName: "app.dashed")
                .resizable()
                .padding(6)
                .foregroundStyle(.tertiary)
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
