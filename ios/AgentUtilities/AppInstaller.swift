import SwiftUI
import UIKit

/// Opens iOS's own install prompt for a build, from its notification or the App Builds list. Only builds on the owner's
/// server can be installed: a notification names a build, never an address.
@MainActor
final class AppInstaller: ObservableObject {
    static let shared = AppInstaller()

    enum Progress: Equatable {
        /// Tapped, and iOS's prompt isn't up yet.
        case opening
        case failed(String, canRetry: Bool = false)
    }

    @Published private(set) var progress: [String: Progress] = [:]

    /// For a tapped notification, which has no row to show a failure in: an alert says it instead.
    func installFromNotification(_ id: String) async {
        await install(id)
        guard case .failed(let reason, let canRetry) = progress[id] else { return }
        progress[id] = nil

        let alert = UIAlertController(title: "Can't Install This App", message: reason, preferredStyle: .alert)
        if canRetry {
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            let retry = UIAlertAction(title: "Try Again", style: .default) { _ in Task { await self.installFromNotification(id) } }
            alert.addAction(retry)
            alert.preferredAction = retry
        } else {
            alert.addAction(UIAlertAction(title: "OK", style: .default))
        }
        // A tapped notification can get here before the app has anything on screen to show it over.
        _ = await wait(upTo: 10, until: { UIApplication.shared.applicationState == .active && Self.frontmost != nil })
        guard let frontmost = Self.frontmost else {
            DiagnosticsLog.log("install \(id.prefix(6)) nowhere to show the failure")
            return
        }
        frontmost.present(alert, animated: true)
    }

    func install(_ id: String) async {
        guard progress[id] != .opening else { return }
        guard let prompt = Self.promptURL(for: id) else {
            progress[id] = .failed("Apps can only be installed from a server with an https:// address. Check Settings → Server.")
            return
        }
        progress[id] = .opening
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
            progress[id] = .failed("iOS couldn't open the install prompt. Try again.", canRetry: true)
            return
        }

        DiagnosticsLog.log("install \(id.prefix(6)) prompt requested")

        // iOS asks in an alert over the app, which is inactive until the owner answers. The rest is up to iOS: it doesn't
        // say which button was tapped, and shows the download on the Home Screen.
        let asked = await wait(upTo: 20, until: { UIApplication.shared.applicationState != .active })
        progress[id] = nil
        guard asked else {
            DiagnosticsLog.log("install \(id.prefix(6)) no prompt appeared")
            return
        }

        // iOS doesn't replace an app while it's on screen, so step aside for its own updates.
        guard build?.bundleId == Bundle.main.bundleIdentifier,
              await wait(upTo: 600, until: { UIApplication.shared.applicationState == .active }) else { return }
        DiagnosticsLog.log("install \(id.prefix(6)) updating this app, leaving the screen")
        UIControl().sendAction(#selector(URLSessionTask.suspend), to: UIApplication.shared, for: nil)
    }

    /// The link that makes iOS offer an app, for a build on the configured server.
    static func promptURL(for id: String) -> URL? {
        guard id.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil,
              let server = AppSettings.serverURL, server.scheme?.lowercased() == "https",
              let manifest = server.appending(path: "builds/\(id)/manifest.plist").absoluteString
                .addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-._~"))) else { return nil }
        return URL(string: "itms-services://?action=download-manifest&url=\(manifest)")
    }

    /// What's on top, such as Settings, as only that can show an alert.
    private static var frontmost: UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = scenes.compactMap(\.keyWindow).first?.rootViewController
        while let next = top?.presentedViewController, next.isBeingDismissed == false { top = next }
        return top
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

/// Settings → App Builds: the builds agents sent, to install one that was missed or go back to an earlier one. Tapping
/// one brings up iOS's prompt and nothing of ours.
struct AppBuildsView: View {
    @State private var builds: [AppBuild]?
    @State private var failed = false
    @ObservedObject private var installer = AppInstaller.shared

    var body: some View {
        List {
            ForEach(builds ?? []) { build in
                Button {
                    Task { await installer.install(build.id) }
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
    }

    private func row(_ build: AppBuild) -> some View {
        HStack(spacing: 12) {
            AppIcon(build: build)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(build.name)
                    if installer.progress[build.id] == .opening { ProgressView().controlSize(.mini) }
                }
                Text("\(build.versionLabel) · \(build.sentAt.formatted(.relative(presentation: .named)))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if let notes = build.notes {
                    Text(notes)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(4)
                }
                if case .failed(let reason, _) = installer.progress[build.id] {
                    Text(reason)
                        .font(.caption)
                        .foregroundStyle(.orange)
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
