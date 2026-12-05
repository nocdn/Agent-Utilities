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
                    }
                }
        }
        .onChange(of: scenePhase) { _, phase in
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
        LocationService.shared.applyMode()
        AgentConnection.shared.start()
        application.registerForRemoteNotifications()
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
        [.banner, .list, .sound]
    }

    @MainActor
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        switch userInfo["kind"] as? String {
        case "agent_message":
            // A link the agent attached opens straight away (e.g. a web page or another app).
            if let link = userInfo["url"] as? String, let url = URL(string: link) {
                await UIApplication.shared.open(url)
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
}
