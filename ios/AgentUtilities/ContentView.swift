import Contacts
import CoreLocation
import CoreMotion
import EventKit
import HealthKit
import SwiftUI
import UserNotifications

struct ContentView: View {
    @State private var isShowingSettings = false

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 24) {
                VStack(alignment: .leading, spacing: 10) {
                    Image(systemName: "location")
                        .font(.system(size: 44, weight: .semibold))
                        .foregroundStyle(.tint)

                    Text("Agent Utilities")
                        .font(.largeTitle.bold())

                    Text("Connect this iPhone to your own MCP server so AI agents can work with it. Requests run on the phone itself and the answer goes straight back to the agent.")
                        .font(.body)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(alignment: .leading, spacing: 14) {
                    Label("Agents can ask for your current location, even while the app is closed.", systemImage: "location.fill")
                    Label("Agents can add, update and complete your reminders.", systemImage: "checklist")
                    Label("Agents can send notifications straight to your phone.", systemImage: "bell.badge")
                }
                .font(.callout)
                .foregroundStyle(.secondary)

                Spacer()

                HStack {
                    Spacer()

                    Button("Settings") {
                        isShowingSettings = true
                    }

                    Spacer()
                }
            }
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .leading)
            .agentMessageSheet(isEnabled: isShowingSettings == false)
            .fullScreenCover(isPresented: $isShowingSettings) {
                SettingsView()
                    .agentMessageSheet(isEnabled: true)
            }
        }
    }
}

struct SettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @AppStorage(SettingsKey.sharingEnabled, store: AppSettings.defaults) private var sharingEnabled = false
    @AppStorage(SettingsKey.backgroundEnabled, store: AppSettings.defaults) private var backgroundEnabled = false
    @AppStorage(SettingsKey.historyEnabled, store: AppSettings.defaults) private var historySwitch = true
    @AppStorage(SettingsKey.notifyOnRequest, store: AppSettings.defaults) private var notifyOnRequest = false
    @AppStorage(SettingsKey.notifyOnLocationAccess, store: AppSettings.defaults) private var notifyOnLocationAccess = false
    @AppStorage(SettingsKey.notifyOnBatteryAccess, store: AppSettings.defaults) private var notifyOnBatteryAccess = false
    @AppStorage(SettingsKey.notifyOnLocationRequest, store: AppSettings.defaults) private var notifyOnLocationRequest = true
    @AppStorage(SettingsKey.mediaProxyEnabled, store: AppSettings.defaults) private var mediaProxyEnabled = false
    @ObservedObject private var mediaProxy = MediaProxy.shared
    @AppStorage(SettingsKey.serverURL, store: AppSettings.defaults) private var serverURL = ""
    @AppStorage(SettingsKey.authToken, store: AppSettings.defaults) private var authToken = ""
    @AppStorage(SettingsKey.remindersEnabled, store: AppSettings.defaults) private var remindersEnabled = true
    @AppStorage(SettingsKey.contactsEnabled, store: AppSettings.defaults) private var contactsEnabled = true
    @AppStorage(SettingsKey.motionEnabled, store: AppSettings.defaults) private var motionEnabled = true
    @AppStorage(SettingsKey.healthEnabled, store: AppSettings.defaults) private var healthEnabled = false
    @AppStorage(SettingsKey.notifyOnHealthAccess, store: AppSettings.defaults) private var notifyOnHealthAccess = false
    @AppStorage(SettingsKey.notifyOnHealthRequest, store: AppSettings.defaults) private var notifyOnHealthRequest = true
    @StateObject private var permissions = FeaturePermissions()
    @ObservedObject private var location = LocationService.shared
    @ObservedObject private var connection = AgentConnection.shared
    @ObservedObject private var places = PlacesStore.shared
    @State private var placeEditor: PlaceEditorItem?
    @State private var sendState: SendState = .idle
    @State private var deleteState: DeleteState = .idle
    @State private var confirmDelete = false

    /// What the place editor sheet shows: a saved place, or a new one when `place` is nil.
    private struct PlaceEditorItem: Identifiable {
        let id = UUID()
        let place: SavedPlace?
    }

    private enum SendState: Equatable {
        case idle, sending, sent, failed(String)
    }

    private enum DeleteState: Equatable {
        case idle, deleting, deleted(String), failed(String)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Toggle(isOn: $sharingEnabled) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Share location with agents")
                            Text("Let agents connected to your server ask for this iPhone's current location.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    Toggle(isOn: $backgroundEnabled) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Update location in the background")
                            Text("Send your location whenever you move a significant distance, so agents have a recent position without waking the phone. iOS shows the location arrow while this is on.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(sharingEnabled == false)

                    Toggle(isOn: $historySwitch) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Location history")
                            Text("Keep a record of the places you visit and the routes between them on your server, so agents can see where you've been. Uses iOS's low-power visit and significant-change updates, never continuous GPS.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(sharingEnabled == false || backgroundEnabled == false)
                }

                Section {
                    Toggle(isOn: $notifyOnLocationAccess) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Location access")
                            Text("Tell me each time an agent reads my location: where I am now, my last known location, my places or my location history.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(sharingEnabled == false)

                    Toggle(isOn: $notifyOnLocationRequest) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Location requests")
                            Text("Ask me to tap when an agent wants my location and the app can't get it by itself. With this off, those requests fail.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(sharingEnabled == false)

                    Toggle(isOn: $notifyOnBatteryAccess) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Battery checks")
                            Text("Tell me each time an agent checks this iPhone's battery level.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    Toggle(isOn: $notifyOnHealthAccess) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Health access")
                            Text("Tell me each time an agent reads my health data.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(healthEnabled == false)

                    Toggle(isOn: $notifyOnHealthRequest) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Health requests")
                            Text("Ask me to unlock this iPhone when an agent wants health data while it's locked. With this off, those requests fail.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(healthEnabled == false)

                    Toggle(isOn: $notifyOnRequest) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Reminder changes")
                            Text("Tell me each time an agent adds, changes, completes or deletes a reminder.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                } header: {
                    Text("Notifications")
                }

                Section {
                    ForEach(places.places) { place in
                        Button {
                            placeEditor = PlaceEditorItem(place: place)
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(place.name)
                                    .foregroundStyle(.primary)
                                Text("\(Int(place.radius)) m radius")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .onDelete { places.remove(at: $0) }

                    Button {
                        placeEditor = PlaceEditorItem(place: nil)
                    } label: {
                        Label("Add Place", systemImage: "plus")
                    }
                    .disabled(places.places.count >= PlacesStore.maxPlaces)
                } header: {
                    Text("Places")
                } footer: {
                    Text(placesFooter)
                }

                Section {
                    LabeledContent("Access", value: accessLabel)
                    LabeledContent("Precise Location", value: location.accuracyAuthorization == .fullAccuracy ? "On" : "Off")

                    if location.authorization == .notDetermined || location.authorization == .authorizedWhenInUse {
                        Button {
                            location.requestAuthorization()
                        } label: {
                            Label(location.authorization == .notDetermined ? "Allow Location Access" : "Allow Always Access", systemImage: "location")
                        }
                    }
                    if location.authorization != .authorizedAlways || location.accuracyAuthorization != .fullAccuracy {
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        } label: {
                            Label("Open Location Settings", systemImage: "gear")
                        }
                    }
                } header: {
                    Text("Location Access")
                } footer: {
                    Text("Choose Always and turn on Precise Location so agents get an exact answer even while the app is closed.")
                }

                Section {
                    featureToggle("Reminders", isOn: $remindersEnabled, detail: "Let agents read, add, change and complete reminders, including timed, repeating and location-based ones.", status: permissions.reminders, feature: .reminders)
                    featureToggle("Contacts", isOn: $contactsEnabled, detail: "Let agents look up people's phone numbers, email addresses and addresses.", status: permissions.contacts, feature: .contacts)
                    featureToggle("Motion & Fitness", isOn: $motionEnabled, detail: "Let agents read your step count and whether you're walking, driving or still.", status: permissions.motion, feature: .motion)
                    featureToggle("Health", isOn: $healthEnabled, detail: "Let agents read your workouts, heart rate, sleep, activity rings and everything else in Health. They can't change anything, and nothing is stored on your server.", status: permissions.health, feature: .health)
                    if healthEnabled, permissions.health == .allowed {
                        Button {
                            Task { await permissions.requestMedications() }
                        } label: {
                            Label("Share Medications…", systemImage: "pills")
                        }
                        Button {
                            Task { await permissions.requestPrescriptions() }
                        } label: {
                            Label("Share Glasses Prescriptions…", systemImage: "eyeglasses")
                        }
                    }

                    LabeledContent("Notifications", value: permissions.notifications.label)
                    if permissions.notifications == .notDetermined {
                        Button {
                            Task {
                                await Notifier.requestAuthorization()
                                await permissions.refresh()
                            }
                        } label: {
                            Label("Allow Notifications", systemImage: "bell.badge")
                        }
                    }
                } header: {
                    Text("Agent Access")
                } footer: {
                    Text("Agents can send you notifications whenever notifications are allowed. Each feature also needs its iOS permission; turning one on asks for it. To change what Health shares, go to the Health app → your picture → Apps → Agent Utilities. iOS locks Health data about 10 minutes after the iPhone is locked, until you unlock it.")
                }

                Section {
                    NavigationLink {
                        AppBuildsView()
                    } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("App Builds")
                            Text("Install the apps your agents built for this iPhone, or go back to an earlier build.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(AppSettings.isServerConfigured == false)
                }

                Section {
                    Toggle(isOn: $mediaProxyEnabled) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Allow this iPhone as a download proxy")
                            Text("Use this iPhone’s internet connection if the MacBook Air is unavailable. Keep Agent Utilities open. Downloads may use cellular data.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    if mediaProxyEnabled { LabeledContent("Download proxy", value: mediaProxy.status) }
                }

                Section {
                    TextField("https://agents.example.com", text: $serverURL)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Access token", text: $authToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Server")
                } footer: {
                    Text("The URL and access token of your Agent Utilities backend. Agents connect to the same server at /mcp with this token.")
                }

                Section {
                    LabeledContent("Connection") {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(connection.state == .connected ? Color.green : Color.secondary.opacity(0.5))
                                .frame(width: 8, height: 8)
                            Text(connection.state.label)
                        }
                    }
                    LabeledContent("Push Wake-ups", value: connection.pushToken == nil ? "Unavailable" : "Ready")
                    if let lastRequestAt = connection.lastRequestAt {
                        LabeledContent("Last Request") {
                            Text("\(Text(lastRequestAt, style: .relative)) ago")
                        }
                    }

                    Button {
                        sendNow()
                    } label: {
                        HStack {
                            Label("Send Location Now", systemImage: "location.fill")
                            Spacer()
                            switch sendState {
                            case .idle: EmptyView()
                            case .sending: ProgressView()
                            case .sent: Image(systemName: "checkmark").foregroundStyle(.green)
                            case .failed: Image(systemName: "exclamationmark.triangle").foregroundStyle(.orange)
                            }
                        }
                    }
                    .disabled(sharingEnabled == false || AppSettings.isServerConfigured == false || sendState == .sending)
                } header: {
                    Text("Status")
                } footer: {
                    if case .failed(let message) = sendState {
                        Text(message)
                    } else {
                        Text("Send Location Now uploads your current location so agents can read it with get_last_known_location.")
                    }
                }

                Section {
                    Button(role: .destructive) {
                        confirmDelete = true
                    } label: {
                        HStack {
                            Label("Delete Location History", systemImage: "trash")
                            Spacer()
                            if deleteState == .deleting { ProgressView() }
                        }
                    }
                    .disabled(AppSettings.isServerConfigured == false || deleteState == .deleting)
                    .confirmationDialog("Delete your location history from the server?", isPresented: $confirmDelete, titleVisibility: .visible) {
                        Button("Delete History", role: .destructive) { deleteHistory() }
                    } message: {
                        Text("Agents will no longer see where you've been. New places are still recorded while Location history is on.")
                    }
                } footer: {
                    switch deleteState {
                    case .deleted(let detail), .failed(let detail): Text(detail)
                    default: Text("Your server keeps location history for a year by default. Turning Location history off stops recording; this deletes what's already there.")
                    }
                }

                Section {
                    ShareLink(item: DiagnosticsLog.fileURL, preview: SharePreview("Agent Utilities log")) {
                        Label("Export Logs", systemImage: "doc.text.magnifyingglass")
                    }

                    Button(role: .destructive) {
                        DiagnosticsLog.clear()
                    } label: {
                        Label("Clear Logs", systemImage: "trash")
                    }
                } header: {
                    Text("Diagnostics")
                } footer: {
                    Text("A log of connections, wake-ups and location requests is kept on this device to help diagnose missed requests.")
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            // On the Form, not the Places section: a Form applies a section's modifiers to each of its rows, and the
            // copies presenting at once dismissed Settings instead of showing the editor.
            .sheet(item: $placeEditor) { item in
                PlaceEditor(place: item.place)
            }
            .onChange(of: sharingEnabled) { _, enabled in
                if enabled {
                    location.requestAuthorization()
                    Task { await Notifier.requestAuthorization() }
                }
                AgentConnection.shared.settingsChanged()
            }
            .onChange(of: backgroundEnabled) { _, _ in AgentConnection.shared.settingsChanged() }
            .onChange(of: historySwitch) { _, enabled in
                DiagnosticsLog.log("history: switch \(enabled ? "on" : "off")")
                AgentConnection.shared.settingsChanged()
            }
            .onChange(of: notifyOnRequest) { _, enabled in
                if enabled { Task { await Notifier.requestAuthorization() } }
            }
            .onChange(of: notifyOnLocationAccess) { _, enabled in
                if enabled { Task { await Notifier.requestAuthorization() } }
                AgentConnection.shared.settingsChanged()
            }
            .onChange(of: notifyOnBatteryAccess) { _, enabled in
                if enabled { Task { await Notifier.requestAuthorization() } }
                AgentConnection.shared.settingsChanged()
            }
            .onChange(of: notifyOnLocationRequest) { _, _ in AgentConnection.shared.settingsChanged() }
            .onChange(of: remindersEnabled) { _, enabled in featureChanged(.reminders, enabled: enabled) }
            .onChange(of: contactsEnabled) { _, enabled in featureChanged(.contacts, enabled: enabled) }
            .onChange(of: motionEnabled) { _, enabled in featureChanged(.motion, enabled: enabled) }
            .onChange(of: healthEnabled) { _, enabled in featureChanged(.health, enabled: enabled) }
            .onChange(of: notifyOnHealthAccess) { _, enabled in
                if enabled { Task { await Notifier.requestAuthorization() } }
            }
            .task { await permissions.refresh() }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                Task { await permissions.refresh() }
            }
            .onChange(of: mediaProxyEnabled) { _, _ in MediaProxy.shared.refresh() }
            .onChange(of: serverURL) { _, _ in
                AgentConnection.shared.configurationChanged()
                MediaProxy.shared.refresh()
            }
            .onChange(of: authToken) { _, _ in
                AgentConnection.shared.configurationChanged()
                MediaProxy.shared.refresh()
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        dismiss()
                    }
                }
            }
        }
    }

    private var placesFooter: String {
        var about = "Agents can be told when you arrive at or leave these places (\"when I get home, remind me to…\"), and location reminders can use them."
        if places.found.isEmpty == false {
            let names = places.found.map { $0.name.isEmpty ? "a place" : $0.name }.joined(separator: ", ")
            about += " Also watching for your assistant: \(names)."
        }
        if places.places.isEmpty && places.found.isEmpty { return about }
        if sharingEnabled == false || backgroundEnabled == false {
            return about + " They're only watched while Update location in the background is on."
        }
        if location.authorization != .authorizedAlways {
            return about + " They're only watched with Always location access."
        }
        return about
    }

    @ViewBuilder
    private func featureToggle(_ title: String, isOn: Binding<Bool>, detail: String, status: FeaturePermissions.Status, feature: FeaturePermissions.Feature) -> some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                if isOn.wrappedValue, status != .allowed {
                    Text(status == .notDetermined ? "Permission not granted yet." : "\(status.label) in iOS Settings.")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }
        }
        if isOn.wrappedValue, status == .notDetermined {
            Button {
                Task { await permissions.request(feature) }
            } label: {
                Label("Allow \(title) Access", systemImage: "hand.raised")
            }
        } else if isOn.wrappedValue, status == .denied {
            Button {
                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
            } label: {
                Label("Open Settings", systemImage: "gear")
            }
        }
    }

    private func featureChanged(_ feature: FeaturePermissions.Feature, enabled: Bool) {
        Task {
            if enabled { await permissions.request(feature) }
            await AgentConnection.shared.sendStatus()
        }
    }

    private var accessLabel: String {
        switch location.authorization {
        case .authorizedAlways: return "Always"
        case .authorizedWhenInUse: return "While Using"
        case .denied: return "Not Allowed"
        case .restricted: return "Restricted"
        case .notDetermined: return "Not Set"
        @unknown default: return "Unknown"
        }
    }

    private func sendNow() {
        sendState = .sending
        Task {
            do {
                try await AgentConnection.shared.sendLocationNow()
                sendState = .sent
            } catch {
                sendState = .failed((error as? LocationError)?.errorDescription ?? "Couldn't reach the server.")
            }
        }
    }

    private func deleteHistory() {
        deleteState = .deleting
        Task {
            do {
                let deleted = try await DeviceAPI.deleteHistory()
                LocationHistoryRecorder.shared.clearQueue()
                DiagnosticsLog.log("history: deleted on the server (\(deleted.points) points, \(deleted.visits) visits)")
                deleteState = .deleted("Deleted \(deleted.points) points and \(deleted.visits) visits from your server.")
            } catch {
                DiagnosticsLog.log("history: delete failed: \(error.localizedDescription)")
                deleteState = .failed("Couldn't reach the server, so nothing was deleted. Try again when you're online.")
            }
        }
    }
}

/// iOS permission state of the agent features, for the Settings screen.
@MainActor
final class FeaturePermissions: ObservableObject {
    enum Feature { case reminders, contacts, motion, health }

    enum Status: Equatable {
        case allowed, notDetermined, denied

        var label: String {
            switch self {
            case .allowed: return "Allowed"
            case .notDetermined: return "Not Set"
            case .denied: return "Not Allowed"
            }
        }
    }

    @Published private(set) var reminders: Status = .notDetermined
    @Published private(set) var contacts: Status = .notDetermined
    @Published private(set) var motion: Status = .notDetermined
    /// Allowed once iOS's Health sheet was answered: iOS never tells apps what was turned on in it.
    @Published private(set) var health: Status = HealthAccess.wasAsked ? .allowed : .notDetermined
    @Published private(set) var notifications: Status = .notDetermined

    func refresh() async {
        switch EKEventStore.authorizationStatus(for: .reminder) {
        case .fullAccess: reminders = .allowed
        case .notDetermined: reminders = .notDetermined
        default: reminders = .denied
        }
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized, .limited: contacts = .allowed
        case .notDetermined: contacts = .notDetermined
        default: contacts = .denied
        }
        switch CMMotionActivityManager.authorizationStatus() {
        case .authorized: motion = .allowed
        case .notDetermined: motion = .notDetermined
        default: motion = .denied
        }
        if HKHealthStore.isHealthDataAvailable() == false {
            health = .denied
        } else {
            health = await HealthAccess.needsAsking() ? .notDetermined : .allowed
        }
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: notifications = .allowed
        case .notDetermined: notifications = .notDetermined
        default: notifications = .denied
        }
    }

    func request(_ feature: Feature) async {
        switch feature {
        case .reminders:
            if EKEventStore.authorizationStatus(for: .reminder) == .notDetermined {
                _ = try? await EKEventStore().requestFullAccessToReminders()
            }
        case .contacts:
            if CNContactStore.authorizationStatus(for: .contacts) == .notDetermined {
                _ = try? await CNContactStore().requestAccess(for: .contacts)
            }
        case .motion:
            if CMMotionActivityManager.authorizationStatus() == .notDetermined {
                // Core Motion has no explicit request API: the first query shows the prompt.
                let manager = CMMotionActivityManager()
                await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                    manager.queryActivityStarting(from: Date().addingTimeInterval(-60), to: Date(), to: .main) { _, _ in
                        continuation.resume()
                    }
                }
            }
        case .health:
            do {
                try await HealthAccess.request()
            } catch {
                DiagnosticsLog.log("health: permission failed: \(error.localizedDescription)")
            }
        }
        await refresh()
    }

    /// Medications have a sheet of their own, where the owner picks which ones to share.
    func requestMedications() async {
        do {
            try await HealthAccess.requestMedications()
        } catch {
            DiagnosticsLog.log("health: medications failed: \(error.localizedDescription)")
        }
    }

    func requestPrescriptions() async {
        do {
            try await HealthAccess.requestPrescriptions()
        } catch {
            DiagnosticsLog.log("health: prescriptions failed: \(error.localizedDescription)")
        }
    }
}

#Preview {
    ContentView()
}
