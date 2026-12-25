import Foundation
import UIKit

enum SettingsKey {
    static let sharingEnabled = "sharingEnabled"
    /// Renamed from "backgroundEnabled" so existing installs start with background monitoring off.
    static let backgroundEnabled = "backgroundUpdatesEnabled"
    /// Keep a location history (visits and significant-change points) on the server. Needs background updates.
    static let historyEnabled = "locationHistoryEnabled"
    static let mediaProxyEnabled = "mediaProxyEnabled"
    /// A receipt each time an agent changes reminders (it covered location too before `notifyOnLocationAccess`).
    static let notifyOnRequest = "notifyOnRequest"
    /// A receipt each time an agent reads the location: live, last known, history or places. Off by default.
    static let notifyOnLocationAccess = "notifyOnLocationAccess"
    /// A receipt each time an agent checks the battery. Off by default.
    static let notifyOnBatteryAccess = "notifyOnBatteryAccess"
    /// Ask the owner to tap when the app can't answer a location request by itself. On by default.
    static let notifyOnLocationRequest = "notifyOnLocationRequest"
    static let serverURL = "serverURL"
    static let authToken = "authToken"
    static let deviceID = "deviceID"
    static let remindersEnabled = "remindersEnabled"
    static let contactsEnabled = "contactsEnabled"
    static let motionEnabled = "motionEnabled"
    /// Off by default, unlike the other features: health data is more personal.
    static let healthEnabled = "healthEnabled"
    /// iOS's Health sheet was answered. (It never says what was allowed.)
    static let healthAsked = "healthAsked"
    /// A receipt each time an agent reads health data. Off by default.
    static let notifyOnHealthAccess = "notifyOnHealthAccess"
    /// Ask the owner to unlock the phone when an agent wants health data while it's locked. On by default.
    static let notifyOnHealthRequest = "notifyOnHealthRequest"
    /// The owner's saved places (JSON), watched with geofences for place triggers.
    static let savedPlaces = "savedPlaces"
    static let foundPlaces = "foundPlaces"

    /// Everything the app stored in `UserDefaults.standard` before settings moved to the app group.
    static let migrated = [sharingEnabled, backgroundEnabled, notifyOnRequest, serverURL, authToken, deviceID]
}

/// Shared with the notification service extension.
let appGroupIdentifier = "group.bartoszbak.org.agent-utilities"

/// Whether this code is running in the app itself rather than an extension.
let isMainApp = Bundle.main.bundleURL.pathExtension == "app"

enum AppSettings {
    /// Settings live in the app group so the notification service extension can reach the server too.
    static let defaults: UserDefaults = {
        guard let group = UserDefaults(suiteName: appGroupIdentifier) else { return .standard }
        // One-time copy from the app's own defaults (only the app can see those, so never from the extension).
        if isMainApp, group.bool(forKey: "migratedToAppGroup") == false {
            for key in SettingsKey.migrated {
                if let value = UserDefaults.standard.object(forKey: key), group.object(forKey: key) == nil {
                    group.set(value, forKey: key)
                }
            }
            group.set(true, forKey: "migratedToAppGroup")
        }
        return group
    }()

    static var sharingEnabled: Bool { defaults.bool(forKey: SettingsKey.sharingEnabled) }
    static var backgroundEnabled: Bool { defaults.bool(forKey: SettingsKey.backgroundEnabled) }
    /// On unless the owner turns it off; it only records while background updates are on.
    static var historySwitch: Bool { defaults.object(forKey: SettingsKey.historyEnabled) as? Bool ?? true }
    /// Whether the app records location history right now.
    static var historyEnabled: Bool { sharingEnabled && backgroundEnabled && historySwitch }
    static var notifyOnRequest: Bool { defaults.bool(forKey: SettingsKey.notifyOnRequest) }
    static var notifyOnLocationAccess: Bool { defaults.bool(forKey: SettingsKey.notifyOnLocationAccess) }
    static var notifyOnBatteryAccess: Bool { defaults.bool(forKey: SettingsKey.notifyOnBatteryAccess) }
    static var notifyOnLocationRequest: Bool { defaults.object(forKey: SettingsKey.notifyOnLocationRequest) as? Bool ?? true }
    /// Agent features default to on: iOS's own permission prompt is the real gate.
    static var remindersEnabled: Bool { defaults.object(forKey: SettingsKey.remindersEnabled) as? Bool ?? true }
    static var contactsEnabled: Bool { defaults.object(forKey: SettingsKey.contactsEnabled) as? Bool ?? true }
    static var motionEnabled: Bool { defaults.object(forKey: SettingsKey.motionEnabled) as? Bool ?? true }
    static var healthEnabled: Bool { defaults.bool(forKey: SettingsKey.healthEnabled) }
    static var notifyOnHealthAccess: Bool { defaults.bool(forKey: SettingsKey.notifyOnHealthAccess) }
    static var notifyOnHealthRequest: Bool { defaults.object(forKey: SettingsKey.notifyOnHealthRequest) as? Bool ?? true }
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
        // The extension must never mint its own id: the server would see a second device.
        if isMainApp == false { return defaults.string(forKey: SettingsKey.deviceID) ?? "" }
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
        // Switches by key, for testing in the simulator: -AUSet sharingEnabled=1,backgroundUpdatesEnabled=1
        for pair in value(after: "-AUSet")?.split(separator: ",") ?? [] {
            let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
            guard parts.count == 2, [SettingsKey.sharingEnabled, SettingsKey.backgroundEnabled, SettingsKey.historyEnabled, SettingsKey.healthEnabled, SettingsKey.notifyOnHealthAccess, SettingsKey.notifyOnHealthRequest, "testHealthLocked"].contains(parts[0]) else { continue }
            defaults.set(parts[1] == "1" || parts[1].lowercased() == "yes", forKey: parts[0])
        }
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

    /// Level from 0 to 1 (iOS rounds it to 5%; -1 when unknown, as in the simulator), charging state and Low Power Mode.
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
        return ["level": Double(device.batteryLevel), "state": state, "low_power_mode": ProcessInfo.processInfo.isLowPowerModeEnabled]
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
