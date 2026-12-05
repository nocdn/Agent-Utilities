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

    /// Silent (and alert) pushes from the server wake the app to answer a location request.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard userInfo["kind"] as? String == "location_request" else {
            completionHandler(.noData)
            return
        }
        let requestID = userInfo["requestId"] as? String
        DiagnosticsLog.log("remote notification wake request=\(requestID?.prefix(8) ?? "-")")
        Task {
            let connection = AgentConnection.shared
            if let requestID {
                await connection.handleLocationRequest(id: requestID)
            }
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

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let userInfo = response.notification.request.content.userInfo
        guard userInfo["kind"] as? String == "location_request" else { return }
        if LocationService.shared.authorization == .notDetermined {
            LocationService.shared.requestAuthorization()
        }
        await AgentConnection.shared.wake()
    }
}
