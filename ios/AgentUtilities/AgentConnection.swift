import CoreLocation
import Foundation
import os
import UIKit

/// Keeps a WebSocket open to the Agent Utilities backend and answers agent requests.
/// When the socket is unavailable (e.g. the app was woken by a push), the same messages go over HTTP.
@MainActor
final class AgentConnection: NSObject, ObservableObject {
    static let shared = AgentConnection()

    enum State: Equatable {
        case notConfigured
        case disconnected
        case connecting
        case connected
        case failed(String)

        var label: String {
            switch self {
            case .notConfigured: return "Not configured"
            case .disconnected: return "Disconnected"
            case .connecting: return "Connecting…"
            case .connected: return "Connected"
            case .failed(let reason): return reason
            }
        }
    }

    @Published private(set) var state: State = .notConfigured
    @Published private(set) var lastRequestAt: Date?
    @Published private(set) var pushToken: String?

    private let logger = Logger(subsystem: "bartoszbak.org.agent-utilities", category: "connection")
    private lazy var session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    private var socket: URLSessionWebSocketTask?
    private var reconnectAttempt = 0
    private var reconnectTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var configurationTask: Task<Void, Never>?
    private var inFlight = Set<String>()
    private var completed = Set<String>()
    /// When the server last answered a hello; checkIn() says hello again once this is old.
    private var lastWelcomeAt: Date?
    private var connectedAt: Date?
    private var lastUpdateSentAt: Date?
    private var lastUpdateLocation: CLLocation?

    override init() {
        super.init()
        LocationService.shared.onBackgroundUpdate = { [weak self] locations in
            if AppSettings.historyEnabled {
                // Every fix goes into the history (and keeps get_last_known_location fresh on the way).
                Task { await LocationHistoryRecorder.shared.record(locations) }
            } else if let latest = locations.last {
                self?.sendBackgroundUpdate(latest)
            }
        }
        LocationService.shared.onVisit = { visit in
            Task { await LocationHistoryRecorder.shared.record(visit) }
        }
        LocationService.shared.onPlaceEvent = { placeID, kind, location in
            Task { await LocationHistoryRecorder.shared.recordPlace(placeID, kind: kind, location: location) }
        }
        LocationService.shared.onLeashExit = { location in
            Task {
                await LocationHistoryRecorder.shared.leashExited(location)
                // The owner is on the move: pick up any location an agent wants watched before they get there.
                await AgentConnection.shared.checkIn()
            }
        }
        LocationService.shared.onAuthorizationChange = { [weak self] in
            Task { await self?.sendStatus() }
        }
    }

    // MARK: Lifecycle

    func start() {
        guard socket == nil else { return }
        connect()
    }

    /// Called when the server URL or token changes; debounced so typing doesn't reconnect on every key.
    func configurationChanged() {
        configurationTask?.cancel()
        configurationTask = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard Task.isCancelled == false else { return }
            self.disconnect()
            self.reconnectAttempt = 0
            self.connect()
        }
    }

    func settingsChanged() {
        LocationService.shared.applyMode()
        Task { await sendStatus() }
    }

    /// Runs when the app becomes active, is woken by a push, or a notification is tapped.
    func wake() async {
        // After a suspension iOS has usually torn the socket down without telling us, so a socket that
        // looks connected may be dead. Reconnect unless it was opened moments ago.
        let isFresh = state == .connected && (connectedAt.map { Date().timeIntervalSince($0) < 5 } ?? false)
        if isFresh == false {
            disconnect()
            connect()
        }
        await sendStatus()
        await answerPendingRequests()
        await LocationHistoryRecorder.shared.flush()
        await PromptResponseStore.flushPending()
        await CommandExecutor.clearReadNotifications()
        // On its own: GPS can take a while, and iOS is waiting to hear that a push was handled.
        Task { await LocationHistoryRecorder.shared.retryRoughFix() }
    }

    /// Says hello if the server hasn't heard from the app for a while, which also collects the locations agents
    /// want watched. Runs on background wakes (the moving geofence), where nothing else talks to the server.
    func checkIn() async {
        guard AppSettings.isServerConfigured else { return }
        if let lastWelcomeAt, Date().timeIntervalSince(lastWelcomeAt) < 5 * 60 { return }
        let application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "CheckIn")
        defer { if task != .invalid { application.endBackgroundTask(task) } }
        await sendStatus()
    }

    func updatePushToken(_ token: String) {
        pushToken = token
        Task { await sendStatus() }
    }

    private func connect() {
        guard let base = AppSettings.serverURL, AppSettings.authToken.isEmpty == false,
              var components = URLComponents(url: base.appending(path: "device/ws"), resolvingAgainstBaseURL: false) else {
            state = .notConfigured
            return
        }
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        guard let url = components.url else {
            state = .failed("Invalid server URL")
            return
        }

        reconnectTask?.cancel()
        var request = URLRequest(url: url)
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        let task = session.webSocketTask(with: request)
        socket = task
        state = .connecting
        task.resume()
        receive(on: task)
    }

    private func disconnect() {
        pingTask?.cancel()
        reconnectTask?.cancel()
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        state = AppSettings.isServerConfigured ? .disconnected : .notConfigured
    }

    private func socketClosed(_ task: URLSessionWebSocketTask, reason: String?) {
        guard task === socket else { return }
        DiagnosticsLog.log("socket closed: \(reason ?? "server closed")")
        socket = nil
        pingTask?.cancel()
        state = reason.map { .failed($0) } ?? .disconnected
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        guard AppSettings.isServerConfigured else { return }
        reconnectTask?.cancel()
        let delay = min(pow(2, Double(reconnectAttempt)), 30)
        reconnectAttempt += 1
        reconnectTask = Task {
            try? await Task.sleep(for: .seconds(delay))
            guard Task.isCancelled == false, self.socket == nil else { return }
            self.connect()
        }
    }

    private func socketOpened(_ task: URLSessionWebSocketTask) {
        guard task === socket else { return }
        reconnectAttempt = 0
        state = .connected
        connectedAt = Date()
        DiagnosticsLog.log("socket connected")
        Task {
            await sendStatus()
            await LocationHistoryRecorder.shared.flush()
            await PromptResponseStore.flushPending()
        }
        pingTask?.cancel()
        pingTask = Task {
            while Task.isCancelled == false {
                try? await Task.sleep(for: .seconds(25))
                guard Task.isCancelled == false, task === self.socket else { return }
                task.sendPing { error in
                    guard let error else { return }
                    Task { @MainActor in AgentConnection.shared.socketClosed(task, reason: error.localizedDescription) }
                }
            }
        }
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self else { return }
                switch result {
                case .failure(let error):
                    self.socketClosed(task, reason: self.describe(error))
                case .success(let message):
                    let data: Data?
                    switch message {
                    case .string(let text): data = text.data(using: .utf8)
                    case .data(let raw): data = raw
                    @unknown default: data = nil
                    }
                    if let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        self.handle(json)
                    }
                    self.receive(on: task)
                }
            }
        }
    }

    private func describe(_ error: Error) -> String {
        if let response = socket?.response as? HTTPURLResponse, response.statusCode == 401 {
            return "Wrong access token"
        }
        return (error as NSError).localizedDescription
    }

    // MARK: Messages

    private func handle(_ message: [String: Any]) {
        switch message["type"] as? String {
        case "location_request", "command":
            Task { await handleRequest(message) }
        case "welcome":
            lastWelcomeAt = Date()
            if let watch = message["watch"] as? [[String: Any]] { PlacesStore.shared.setFound(watch) }
            for request in message["pending"] as? [[String: Any]] ?? [] {
                Task { await handleRequest(request) }
            }
        case "watch":
            if let watch = message["watch"] as? [[String: Any]] { PlacesStore.shared.setFound(watch) }
        case "ping":
            Task { await send(["type": "pong"]) }
        default:
            break
        }
    }

    /// Sends over the WebSocket when connected, otherwise over HTTP so it also works from a background wake.
    @discardableResult
    private func send(_ message: [String: Any]) async -> Bool {
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return false }

        // Answers to agent requests and location fixes always go over HTTP: the server acknowledges
        // them, whereas a WebSocket write "succeeds" even when the socket died during a suspension.
        let needsAcknowledgement = message["requestId"] != nil || message["type"] as? String == "location"
        if needsAcknowledgement == false, let socket, state == .connected, let text = String(data: data, encoding: .utf8) {
            do {
                try await socket.send(.string(text))
                return true
            } catch {
                logger.error("WebSocket send failed: \(error.localizedDescription, privacy: .public)")
            }
        }

        // Over HTTP, the server answers a hello with the welcome (pending requests, locations to watch).
        if message["type"] as? String == "hello" {
            guard let reply = await DeviceAPI.postReply(message) else { return false }
            handle(reply)
            return true
        }

        // Results are retried: losing one means the agent times out although the work was done.
        let isResult = ["location", "command_result", "location_error"].contains(message["type"] as? String ?? "")
        return await DeviceAPI.post(message, attempts: isResult && message["requestId"] != nil ? 3 : 1)
    }

    func sendStatus() async {
        guard AppSettings.isServerConfigured else { return }
        let location = LocationService.shared
        var message: [String: Any] = [
            "type": "hello",
            "device": [
                "id": AppSettings.deviceID,
                "name": DeviceInfo.name,
                "model": DeviceInfo.model,
                "platform": "iOS",
                "systemVersion": UIDevice.current.systemVersion,
                "appVersion": DeviceInfo.appVersion,
                "timeZone": TimeZone.current.identifier,
            ],
            "battery": DeviceInfo.battery,
            // install_app: notifications about app builds open iOS's install prompt (AppInstaller).
            "capabilities": CommandExecutor.commands.union(["install_app"]).sorted(),
            "permissions": [
                "authorization": location.authorizationDescription,
                "accuracy": location.accuracyDescription,
                "sharingEnabled": AppSettings.sharingEnabled,
                "backgroundEnabled": AppSettings.backgroundEnabled,
                "historyEnabled": AppSettings.historyEnabled,
                "notificationsAuthorized": await Notifier.isAuthorized(),
                "notifyOnLocationAccess": AppSettings.notifyOnLocationAccess,
                "notifyOnLocationRequest": AppSettings.notifyOnLocationRequest,
                "notifyOnBatteryAccess": AppSettings.notifyOnBatteryAccess,
                "features": CommandExecutor.features(),
            ],
            "history": LocationHistoryRecorder.shared.status,
            "places": PlacesStore.shared.places.map(\.dictionary),
            "watching": LocationService.shared.watchingFoundIDs,
        ]
        if let pushToken {
            message["push"] = ["token": pushToken, "environment": DeviceInfo.pushEnvironment]
        }
        await send(message)
    }

    private func answerPendingRequests() async {
        guard AppSettings.isServerConfigured else { return }
        for item in await DeviceAPI.pending() {
            await handleRequest(item)
        }
    }

    /// Entry point for a request from any channel: socket, push payload or the pending list.
    func handleRequest(_ message: [String: Any]) async {
        guard let id = message["requestId"] as? String else { return }
        let type = message["type"] as? String ?? message["kind"] as? String
        if type == "location_request" {
            await handleLocationRequest(id: id)
        } else if type == "command" {
            if let command = message["command"] as? String, let params = message["params"] as? [String: Any] {
                await handleCommand(id: id, command: command, params: params)
            } else {
                // The push left out oversized parameters; fetch the full request.
                await answerPendingRequests()
            }
        }
    }

    // MARK: Commands (reminders, contacts, motion, health, device status)

    func handleCommand(id: String, command: String, params: [String: Any], afterUnlock: Bool = false) async {
        guard inFlight.contains(id) == false, completed.contains(id) == false else { return }
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        // Before claiming: an app suspended while holding a claim would keep the extension from answering.
        let application = UIApplication.shared
        let backgroundTask = application.beginBackgroundTask(withName: "Command")
        defer { if backgroundTask != .invalid { application.endBackgroundTask(backgroundTask) } }
        guard RequestClaims.claim(id) else {
            // The extension has it. If it finished but couldn't reach the server, deliver its saved result.
            DiagnosticsLog.log("command \(id.prefix(8)) \(command) already claimed")
            if await RequestClaims.deliverSaved(id, waiting: 10) != nil { completed.insert(id) }
            return
        }
        let isActive = application.applicationState == .active
        DiagnosticsLog.log("command \(id.prefix(8)) \(command) state=\(application.applicationState.rawValue)")
        lastRequestAt = Date()
        await send(["type": "request_state", "requestId": id, "state": "running"])

        if isActive, AppSettings.healthEnabled, HealthAccess.wasAsked == false, HealthReader.commands.contains(command) {
            // iOS is about to show its Health sheet, which takes a while to go through.
            await send(["type": "request_state", "requestId": id, "state": "awaiting_user", "message": "The iPhone is asking its owner to allow Health access."])
        }

        do {
            let result = try await CommandExecutor.run(command, params: params, interactive: isActive)
            let summary = CommandExecutor.summary(command, params: params, result: result)
            let message: [String: Any] = ["type": "command_result", "requestId": id, "ok": true, "result": result]
            RequestClaims.finish(id, summary: summary, message: message)
            completed.insert(id)
            let delivered = await send(message)
            if delivered { RequestClaims.markDelivered(id) }
            DiagnosticsLog.log("command \(id.prefix(8)) done delivered=\(delivered)")
            Notifier.clearRequestNotification(id)
            let isRead = CommandExecutor.readOnly.contains(command)
            if let thread = CommandExecutor.receiptThread(command, params: params) {
                await Notifier.postReceipt(summary, command: command, thread: thread)
            }
            if isRead {
                // The extension may show the passive fallback push a moment later; tidy it away.
                try? await Task.sleep(for: .seconds(2))
                await CommandExecutor.clearReadNotifications()
            } else if AppSettings.notifyOnRequest, isActive == false {
                await Notifier.postReceipt(summary, command: command, thread: "agent-receipts")
            }
            Task { await sendStatus() }
        } catch {
            let failure = CommandError.wrap(error)
            if failure.code == "permission_needed" {
                // iOS only shows permission prompts in the foreground: ask the owner to open the app.
                RequestClaims.release(id)
                await Notifier.postCommandPrompt(requestID: id, command: command, text: CommandExecutor.prompt(command, params: params, error: failure))
                await send(["type": "request_state", "requestId": id, "state": "awaiting_user", "message": failure.message])
                DiagnosticsLog.log("command \(id.prefix(8)) needs \(failure.feature ?? "permission")")
                return
            }
            if failure.code == HealthAccess.locked.code, AppSettings.notifyOnHealthRequest, afterUnlock == false {
                RequestClaims.release(id)
                await send(["type": "request_state", "requestId": id, "state": "awaiting_user", "code": failure.code, "message": failure.message])
                DiagnosticsLog.log("command \(id.prefix(8)) needs unlocking")
                await Notifier.postUnlockPrompt(requestID: id, command: command, text: CommandExecutor.prompt(command, params: params, error: failure))
                // The owner may just unlock the phone without tapping: answer then, while iOS lets the app run.
                if await unlocked() {
                    inFlight.remove(id)
                    await handleCommand(id: id, command: command, params: params, afterUnlock: true)
                }
                return
            }
            let message: [String: Any] = ["type": "command_result", "requestId": id, "ok": false, "error": ["code": failure.code, "message": failure.message]]
            RequestClaims.finish(id, summary: .init(title: "Agent request failed", body: failure.message), message: message)
            completed.insert(id)
            if await send(message) { RequestClaims.markDelivered(id) }
            DiagnosticsLog.log("command \(id.prefix(8)) failed: \(failure.code) \(failure.message)")
            Notifier.clearRequestNotification(id)
        }
    }

    /// Waits for the owner to unlock the phone, for as long as iOS allows in the background.
    private func unlocked() async -> Bool {
        let application = UIApplication.shared, deadline = Date().addingTimeInterval(42) // the server waits 45
        while Date() < deadline, application.applicationState == .active || application.backgroundTimeRemaining > 6 {
            if application.isProtectedDataAvailable { return true }
            try? await Task.sleep(for: .milliseconds(400))
        }
        return false
    }

    // MARK: Location requests

    func handleLocationRequest(id: String) async {
        guard inFlight.contains(id) == false, completed.contains(id) == false else { return }
        DiagnosticsLog.log("location request \(id.prefix(8)) state=\(UIApplication.shared.applicationState.rawValue)")
        inFlight.insert(id)
        defer { inFlight.remove(id) }
        lastRequestAt = Date()

        let application = UIApplication.shared
        let backgroundTask = application.beginBackgroundTask(withName: "LocationRequest")
        defer { if backgroundTask != .invalid { application.endBackgroundTask(backgroundTask) } }
        let isActive = application.applicationState == .active

        guard AppSettings.sharingEnabled else {
            completed.insert(id)
            await send(["type": "location_error", "requestId": id, "code": "sharing_disabled",
                        "message": "Location sharing is turned off in the Agent Utilities app."])
            return
        }

        let service = LocationService.shared
        switch service.authorization {
        case .denied, .restricted:
            completed.insert(id)
            await send(["type": "location_error", "requestId": id, "code": "denied",
                        "message": "Location access for Agent Utilities is turned off in iOS Settings."])
            if AppSettings.notifyOnLocationRequest {
                await Notifier.postApprovalNeeded(requestID: id, reason: "Location access is off — tap to fix it.")
            }
            return
        case .notDetermined:
            guard isActive else {
                await awaitUser(id, reason: "Tap to allow location access.", detail: "location permission has not been granted yet")
                return
            }
            // The app is open (e.g. the owner tapped the notification): ask now and continue once they choose.
            await send(["type": "request_state", "requestId": id, "state": "awaiting_user", "message": "waiting for the owner to allow location access"])
            service.requestAuthorization()
            await service.waitForAuthorizationDecision(timeout: 60)
            guard service.isAuthorized else {
                completed.insert(id)
                await send(["type": "location_error", "requestId": id, "code": "denied",
                            "message": "The owner did not allow location access."])
                return
            }
        default:
            break
        }

        await send(["type": "request_state", "requestId": id, "state": "locating"])

        do {
            let location = try await service.freshLocation(timeout: isActive ? 10 : 12)
            let address = await service.address(for: location)
            var payload = serialize(location)
            if let address { payload["address"] = address.dictionary }
            let delivered = await send(["type": "location", "requestId": id, "source": "request", "location": payload])
            DiagnosticsLog.log("request \(id.prefix(8)) answered ±\(Int(location.horizontalAccuracy))m delivered=\(delivered)")
            if delivered {
                completed.insert(id)
                Notifier.clearApprovalNotifications()
                Notifier.clearRequestNotification(id)
                if AppSettings.notifyOnLocationAccess { await Notifier.postShared(address: address?.short ?? address?.city) }
            }
        } catch let error as LocationError where error == .denied || error == .restricted {
            completed.insert(id)
            await send(["type": "location_error", "requestId": id, "code": error.code, "message": error.errorDescription ?? ""])
        } catch {
            if isActive {
                completed.insert(id)
                await send(["type": "location_error", "requestId": id, "code": "unavailable",
                            "message": (error as? LocationError)?.errorDescription ?? error.localizedDescription])
            } else {
                // iOS wouldn't give us a fix in the background (e.g. only While Using access).
                await awaitUser(id, reason: "Tap to share it.", detail: "the app needs to be opened to get a location fix")
            }
        }
    }

    private func awaitUser(_ id: String, reason: String, detail: String) async {
        guard AppSettings.notifyOnLocationRequest else {
            // The owner doesn't want to be asked, so waiting for a tap is pointless: tell the agent why.
            completed.insert(id)
            await send(["type": "location_error", "requestId": id, "code": "needs_owner",
                        "message": "\(detail), and the owner turned off location request notifications. Try again once they've opened the Agent Utilities app."])
            return
        }
        await Notifier.postApprovalNeeded(requestID: id, reason: reason)
        await send(["type": "request_state", "requestId": id, "state": "awaiting_user", "message": detail])
    }

    /// Uploads significant-change updates so `get_last_known_location` stays fresh.
    private func sendBackgroundUpdate(_ location: CLLocation) {
        guard AppSettings.sharingEnabled, AppSettings.isServerConfigured else { return }
        let movedFar = lastUpdateLocation.map { location.distance(from: $0) > 100 } ?? true
        let interval = lastUpdateSentAt.map { Date().timeIntervalSince($0) } ?? .infinity
        guard interval > 300 || (movedFar && interval > 30) else { return }
        lastUpdateSentAt = Date()
        lastUpdateLocation = location
        let application = UIApplication.shared
        let backgroundTask = application.beginBackgroundTask(withName: "LocationUpdate")
        Task {
            await send(["type": "location", "source": "update", "location": serialize(location)])
            if backgroundTask != .invalid { application.endBackgroundTask(backgroundTask) }
        }
    }

    /// Submits the user's answer (or dismissal) to an interactive notification prompt over HTTP,
    /// keeping it durably queued in the App Group container if the network is temporarily unavailable.
    @discardableResult
    func submitPromptResponse(promptId: String, action: String, optionId: String?, label: String?) async -> Bool {
        let application = UIApplication.shared
        let backgroundTask = application.beginBackgroundTask(withName: "PromptResponse")
        defer { if backgroundTask != .invalid { application.endBackgroundTask(backgroundTask) } }
        PromptResponseStore.record(promptId: promptId, action: action, optionId: optionId, label: label)
        Notifier.clearPromptNotification(promptId)
        return await PromptResponseStore.deliver(promptId, attempts: 3)
    }

    /// Sends the current location without an agent asking (Settings → Send Location Now).
    func sendLocationNow() async throws {
        let location = try await LocationService.shared.freshLocation(timeout: 10)
        let address = await LocationService.shared.address(for: location)
        var payload = serialize(location)
        if let address { payload["address"] = address.dictionary }
        await sendStatus()
        let delivered = await send(["type": "location", "source": "manual", "location": payload])
        if delivered == false { throw URLError(.cannotConnectToHost) }
    }

    private func serialize(_ location: CLLocation) -> [String: Any] {
        location.agentPayload
    }
}

extension AgentConnection: URLSessionWebSocketDelegate {
    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor in self.socketOpened(webSocketTask) }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor in self.socketClosed(webSocketTask, reason: nil) }
    }
}
