import SwiftUI
import UIKit
import UserNotifications

@main
struct AgentUtilitiesApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .onOpenURL { url in
                    if AppSettings.applyConfigurationURL(url) {
                        AgentConnection.shared.configurationChanged()
                        MediaProxy.shared.refresh()
                    }
                }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            MediaProxy.shared.setForeground(phase == .active, background: phase == .background)
            if phase == .active {
                LocationService.shared.applyMode()
                Task { await AgentConnection.shared.wake() }
            }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Notifier.registerCategories()
        AppSettings.applyLaunchArguments()
        let reasons = launchOptions?.keys.map(\.rawValue).joined(separator: ",") ?? "none"
        DiagnosticsLog.log("launch state=\(application.applicationState.rawValue) options=\(reasons)")
        for name in [UIApplication.didEnterBackgroundNotification, UIApplication.willEnterForegroundNotification, UIApplication.willTerminateNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { note in
                DiagnosticsLog.log("lifecycle: \(note.name.rawValue)")
            }
        }

        // The app may be launched in the background by a significant location change or a push;
        // either way, bring the location session and the server connection back up.
        RequestClaims.prune()
        #if DEBUG
        PlacesStore.shared.applyLaunchArguments()
        #endif
        LocationService.shared.applyMode()
        AgentConnection.shared.start()
        application.registerForRemoteNotifications()
        #if DEBUG
        // Simulators never report visits: -AUTestVisit records one (arrival, then departure) where the device is.
        // Simulators can't monitor regions on iOS 27: -AUTestPlace "Home:leave,Home:arrive@150" replays geofence
        // crossings at saved places or found locations (each after the previous, the number after @ being seconds
        // to wait first).
        if let index = ProcessInfo.processInfo.arguments.firstIndex(of: "-AUTestPlace"), ProcessInfo.processInfo.arguments.indices.contains(index + 1) {
            let steps = ProcessInfo.processInfo.arguments[index + 1].split(separator: ",").map(String.init)
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(4))
                for step in steps {
                    let parts = step.split(separator: "@").map(String.init)
                    if parts.count > 1, let wait = Double(parts[1]) { try? await Task.sleep(for: .seconds(wait)) }
                    let pieces = parts[0].split(separator: ":").map(String.init)
                    let store = PlacesStore.shared
                    guard pieces.count == 2, let place = (store.places + store.found).first(where: { $0.name == pieces[0] }) else { continue }
                    DiagnosticsLog.log("test place event: \(pieces[1]) \(place.name)")
                    LocationService.shared.onPlaceEvent?(place.id, pieces[1], LocationService.shared.lastLocation)
                }
            }
        }
        if ProcessInfo.processInfo.arguments.contains("-AUTestRough") {
            // A cell tower's guess, as underground. Clear the simulated location first, or it's improved right away.
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(4))
                let guess = CLLocation(coordinate: .init(latitude: 51.55, longitude: -0.12), altitude: 0, horizontalAccuracy: 1_414, verticalAccuracy: -1, timestamp: Date())
                await LocationHistoryRecorder.shared.record([guess])
            }
        }
        if ProcessInfo.processInfo.arguments.contains("-AUTestVisit") {
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(4))
                guard let here = LocationService.shared.lastLocation?.coordinate else { return DiagnosticsLog.log("test visit: no location yet") }
                let arrival = Date().addingTimeInterval(-40 * 60)
                await LocationHistoryRecorder.shared.record(.init(coordinate: here, accuracy: 35, arrival: arrival, departure: nil))
                await LocationHistoryRecorder.shared.record(.init(coordinate: here, accuracy: 20, arrival: arrival, departure: Date()))
            }
        }
        if let index = ProcessInfo.processInfo.arguments.firstIndex(of: "-AUTestPrompt"), ProcessInfo.processInfo.arguments.indices.contains(index + 1),
           let count = Int(ProcessInfo.processInfo.arguments[index + 1]), count >= 2 {
            Task { @MainActor in
                _ = await Notifier.requestAuthorization()
                try? await Task.sleep(for: .seconds(2))
                let options: [[String: Any]] = (1...min(count, NotificationPromptPayload.maxOptions)).map { i in
                    ["id": "opt_\(i)", "label": "Option \(i)", "destructive": i == count, "unlock": false]
                }
                let content = UNMutableNotificationContent()
                content.title = "Test Prompt (\(options.count))"
                content.body = "Hold this notification to inspect all \(options.count) dynamic actions."
                content.sound = .default
                content.categoryIdentifier = NotificationPromptPayload.categoryIdentifier
                content.userInfo = [
                    "kind": "agent_prompt",
                    "prompt_id": "prm_sim_\(Int(Date().timeIntervalSince1970))",
                    "options": options,
                ]
                let styled = await CommunicationStyle.apply(to: content, sender: content.title)
                let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 2, repeats: false)
                try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "sim-prompt-\(count)", content: styled, trigger: trigger))
            }
        }
        #endif
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        AgentConnection.shared.updatePushToken(token)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("Push registration failed: \(error.localizedDescription)")
    }

    /// Silent (and alert) pushes from the server wake the app to answer a location request or run a command.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        let kind = userInfo["kind"] as? String
        if kind == "watch" {
            // An agent armed a place trigger at a found location: say hello to collect it and start watching.
            DiagnosticsLog.log("remote notification wake watch")
            Task {
                await AgentConnection.shared.wake()
                completionHandler(.newData)
            }
            return
        }
        if kind == "refix" {
            // The last point was rough (no GPS there): the server asks for a better one a minute later.
            DiagnosticsLog.log("remote notification wake refix")
            Task {
                await LocationHistoryRecorder.shared.retryRoughFix()
                completionHandler(.newData)
            }
            return
        }
        guard kind == "location_request" || kind == "command" else {
            completionHandler(.noData)
            return
        }
        DiagnosticsLog.log("remote notification wake \(kind ?? "") request=\((userInfo["requestId"] as? String)?.prefix(8) ?? "-")")
        var message: [String: Any] = [:]
        for (key, value) in userInfo { if let key = key as? String, key != "aps" { message[key] = value } }
        message["type"] = kind
        Task {
            let connection = AgentConnection.shared
            await connection.handleRequest(message)
            await connection.wake()
            completionHandler(.newData)
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // With the app already open there's nothing to tap first: go straight to iOS's install prompt.
        if await openInstall(notification) { return [.list] }
        return [.banner, .list, .sound]
    }

    @MainActor
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        switch userInfo["kind"] as? String {
        case "agent_message":
            // Show the full message in a sheet (with its link, if the agent attached one).
            AgentMessageCenter.shared.message = AgentMessage(response.notification)
        case "app_install":
            openInstall(response.notification)
        case "agent_prompt":
            guard let prompt = NotificationPromptPayload(userInfo: userInfo) else {
                AgentMessageCenter.shared.message = AgentMessage(response.notification)
                return
            }
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier {
                // The user tapped the notification instead of holding it: show the sheet with option buttons.
                AgentMessageCenter.shared.message = AgentMessage(response.notification)
            } else if response.actionIdentifier == UNNotificationDismissActionIdentifier {
                await AgentConnection.shared.submitPromptResponse(promptId: prompt.promptId, action: "dismiss", optionId: nil, label: nil)
            } else if let option = prompt.options.first(where: { $0.id == response.actionIdentifier }) {
                await AgentConnection.shared.submitPromptResponse(promptId: prompt.promptId, action: "option", optionId: option.id, label: option.label)
            }
        case "media_proxy":
            if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
               let id = userInfo["media_job_id"] as? String {
                MediaProxy.shared.accept(job: id)
            }
        case "location_request":
            await AgentConnection.shared.wake()
        case "command":
            // Commands may need a permission prompt, which only works once the app is active; if it isn't yet,
            // the scene becoming active runs wake() instead.
            if UIApplication.shared.applicationState == .active { await AgentConnection.shared.wake() }
        default:
            break
        }
    }

    /// Opens iOS's install prompt for a build, and nothing else of ours unless that fails: the sheet then says why.
    /// False if the notification isn't about a build.
    @MainActor
    @discardableResult
    private func openInstall(_ notification: UNNotification) -> Bool {
        guard notification.request.content.userInfo["kind"] as? String == "app_install",
              let message = AgentMessage(notification), let id = message.buildID else { return false }
        Task {
            await AppInstaller.shared.install(id)
            if case .failed = AppInstaller.shared.progress[id] { AgentMessageCenter.shared.message = message }
        }
        return true
    }
}
