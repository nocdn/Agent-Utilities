import Foundation
import UIKit

enum SettingsKey {
    static let sharingEnabled = "sharingEnabled"
    /// Renamed from "backgroundEnabled" so existing installs start with background monitoring off.
    static let backgroundEnabled = "backgroundUpdatesEnabled"
    static let notifyOnRequest = "notifyOnRequest"
    static let serverURL = "serverURL"
    static let authToken = "authToken"
    static let deviceID = "deviceID"
}

enum AppSettings {
    static let defaults = UserDefaults.standard

    static var sharingEnabled: Bool { defaults.bool(forKey: SettingsKey.sharingEnabled) }
    static var backgroundEnabled: Bool { defaults.bool(forKey: SettingsKey.backgroundEnabled) }
    static var notifyOnRequest: Bool { defaults.bool(forKey: SettingsKey.notifyOnRequest) }
    static var authToken: String { defaults.string(forKey: SettingsKey.authToken)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }

    /// The backend base URL, normalised (scheme added, trailing slash removed).
    static var serverURL: URL? {
        guard var raw = defaults.string(forKey: SettingsKey.serverURL)?.trimmingCharacters(in: .whitespacesAndNewlines),
              raw.isEmpty == false else { return nil }
        if raw.contains("://") == false { raw = "https://" + raw }
        while raw.hasSuffix("/") { raw.removeLast() }
        guard let url = URL(string: raw), url.host() != nil else { return nil }
        return url
    }

    static var isServerConfigured: Bool { serverURL != nil && authToken.isEmpty == false }

    /// A stable identifier for this install, used by the server to tell devices apart.
    static var deviceID: String {
        if let existing = defaults.string(forKey: SettingsKey.deviceID) { return existing }
        let created = UUID().uuidString
        defaults.set(created, forKey: SettingsKey.deviceID)
        return created
    }

    /// Applies `agent-utilities://configure?server=…&token=…` links.
    @discardableResult
    static func applyConfigurationURL(_ url: URL) -> Bool {
        guard url.scheme == "agent-utilities",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        let items = components.queryItems ?? []
        if let server = items.first(where: { $0.name == "server" })?.value { defaults.set(server, forKey: SettingsKey.serverURL) }
        if let token = items.first(where: { $0.name == "token" })?.value { defaults.set(token, forKey: SettingsKey.authToken) }
        return true
    }

    /// Lets a development machine pre-configure the app: `-AUServerURL <url> -AUAuthToken <token>`.
    static func applyLaunchArguments() {
        let arguments = ProcessInfo.processInfo.arguments
        func value(after flag: String) -> String? {
            guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
            return arguments[index + 1]
        }
        if let server = value(after: "-AUServerURL") { defaults.set(server, forKey: SettingsKey.serverURL) }
        if let token = value(after: "-AUAuthToken") { defaults.set(token, forKey: SettingsKey.authToken) }
    }
}

enum DeviceInfo {
    static var name: String { UIDevice.current.name }

    static var model: String {
        var systemInfo = utsname()
        uname(&systemInfo)
        let identifier = withUnsafeBytes(of: &systemInfo.machine) { buffer in
            String(decoding: buffer.prefix(while: { $0 != 0 }), as: UTF8.self)
        }
        return identifier.isEmpty ? UIDevice.current.model : identifier
    }

    static var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "1.0"
        let build = info?["CFBundleVersion"] as? String ?? "1"
        return "\(version) (\(build))"
    }

    @MainActor
    static var battery: [String: Any] {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        let state: String
        switch device.batteryState {
        case .charging: state = "charging"
        case .full: state = "full"
        case .unplugged: state = "unplugged"
        default: state = "unknown"
        }
        return ["level": Double(device.batteryLevel), "state": state]
    }

    /// Debug builds are signed for the APNs sandbox; distribution builds for production.
    static var pushEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }
}
