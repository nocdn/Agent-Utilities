import CoreLocation
import SwiftUI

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

                    Text("Connect this iPhone to your own MCP server so AI agents can ask where you are. When a request comes in, the app takes a fresh location fix and sends it straight back to the agent.")
                        .font(.body)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                VStack(alignment: .leading, spacing: 14) {
                    Label("Agents call get_current_location on your server.", systemImage: "server.rack")
                    Label("Always access lets requests work while the app is closed.", systemImage: "location.fill.viewfinder")
                    Label("You get a notification when a request needs your approval.", systemImage: "bell.badge")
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
            .fullScreenCover(isPresented: $isShowingSettings) {
                SettingsView()
            }
        }
    }
}

struct SettingsView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @AppStorage(SettingsKey.sharingEnabled) private var sharingEnabled = false
    @AppStorage(SettingsKey.backgroundEnabled) private var backgroundEnabled = false
    @AppStorage(SettingsKey.notifyOnRequest) private var notifyOnRequest = false
    @AppStorage(SettingsKey.serverURL) private var serverURL = ""
    @AppStorage(SettingsKey.authToken) private var authToken = ""
    @ObservedObject private var location = LocationService.shared
    @ObservedObject private var connection = AgentConnection.shared
    @State private var sendState: SendState = .idle

    private enum SendState: Equatable {
        case idle, sending, sent, failed(String)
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

                    Toggle(isOn: $notifyOnRequest) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("Notify me on every request")
                            Text("Show a notification each time an agent receives your location.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .disabled(sharingEnabled == false)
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
            .onChange(of: sharingEnabled) { _, enabled in
                if enabled {
                    location.requestAuthorization()
                    Task { await Notifier.requestAuthorization() }
                }
                AgentConnection.shared.settingsChanged()
            }
            .onChange(of: backgroundEnabled) { _, _ in AgentConnection.shared.settingsChanged() }
            .onChange(of: notifyOnRequest) { _, enabled in
                if enabled { Task { await Notifier.requestAuthorization() } }
            }
            .onChange(of: serverURL) { _, _ in AgentConnection.shared.configurationChanged() }
            .onChange(of: authToken) { _, _ in AgentConnection.shared.configurationChanged() }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        dismiss()
                    }
                }
            }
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
}

#Preview {
    ContentView()
}
