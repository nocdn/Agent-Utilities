import Foundation
import Network
import UIKit

/// Foreground-only residential fallback. The server selects destinations, and the phone
/// independently resolves them and connects only to validated public numeric addresses.
@MainActor
final class MediaProxy: ObservableObject {
    static let shared = MediaProxy()

    @Published private(set) var status = "Off"
    private var session: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var connections: [UInt32: NWConnection] = [:]
    private var opening = Set<UInt32>()
    private var active = false
    private var acceptedJob: String?
    private var changedIdleTimer = false
    private let networkQueue = DispatchQueue(label: "org.bartoszbak.agent-utilities.media")

    func setForeground(_ foreground: Bool, background: Bool) {
        active = foreground
        if background { acceptedJob = nil }
        refresh()
    }

    func accept(job: String) {
        guard job.range(of: "^[A-Za-z0-9_-]{22}$", options: .regularExpression) != nil else { return }
        acceptedJob = job
        refresh()
    }

    func refresh() {
        session?.cancel()
        clearSocket()
        let automatically = AppSettings.defaults.bool(forKey: SettingsKey.mediaProxyEnabled)
        guard active, automatically || acceptedJob != nil else {
            status = active ? "Off" : "Paused"
            return
        }
        guard let base = AppSettings.serverURL, base.scheme == "https", !AppSettings.authToken.isEmpty,
              var url = URLComponents(url: base.appending(path: "device/media-proxy"), resolvingAgainstBaseURL: false)
        else { status = "Set an HTTPS server and token"; return }
        url.scheme = "wss"
        url.queryItems = [URLQueryItem(name: "device", value: AppSettings.deviceID)]
        if let job = acceptedJob, !automatically { url.queryItems?.append(URLQueryItem(name: "job", value: job)) }
        guard let endpoint = url.url else { return }
        var request = URLRequest(url: endpoint)
        request.setValue("Bearer \(AppSettings.authToken)", forHTTPHeaderField: "Authorization")
        session = Task {
            while !Task.isCancelled {
                status = "Connecting"
                let ws = URLSession.shared.webSocketTask(with: request)
                ws.maximumMessageSize = 65540
                socket = ws
                ws.resume()
                do {
                    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                        ws.sendPing { error in
                            if let error { continuation.resume(throwing: error) }
                            else { continuation.resume() }
                        }
                    }
                    guard !Task.isCancelled, socket === ws else { return }
                    status = "Available while the app is open"
                    if acceptedJob != nil && !UIApplication.shared.isIdleTimerDisabled {
                        UIApplication.shared.isIdleTimerDisabled = true
                        changedIdleTimer = true
                    }
                    DiagnosticsLog.log("download proxy connected")
                    while socket === ws, !Task.isCancelled {
                        try await handle(try await ws.receive(), on: ws)
                    }
                } catch {
                    guard !Task.isCancelled, socket === ws else { return }
                    clearSocket()
                    if let response = ws.response as? HTTPURLResponse, response.statusCode == 410 {
                        acceptedJob = nil
                        status = "Download finished or expired"
                        return
                    }
                    status = "Waiting for server"
                    try? await Task.sleep(for: .seconds(3))
                }
            }
        }
    }

    private func clearSocket() {
        if changedIdleTimer {
            UIApplication.shared.isIdleTimerDisabled = false
            changedIdleTimer = false
        }
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        for connection in connections.values { connection.cancel() }
        connections.removeAll()
        opening.removeAll()
    }

    private struct Control: Codable {
        let type: String
        let id: UInt32
        var host: String?
        var port: UInt16?
    }

    private func send(_ type: String, id: UInt32, on ws: URLSessionWebSocketTask) async throws {
        let data = try JSONEncoder().encode(Control(type: type, id: id))
        try await ws.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func handle(_ message: URLSessionWebSocketTask.Message, on ws: URLSessionWebSocketTask) async throws {
        guard socket === ws else { return }
        switch message {
        case .string(let text):
            let control = try JSONDecoder().decode(Control.self, from: Data(text.utf8))
            if control.type == "finished" {
                acceptedJob = nil
                refresh()
                return
            }
            if control.type == "close" {
                opening.remove(control.id)
                connections.removeValue(forKey: control.id)?.cancel()
            } else if control.type == "open", let host = control.host, let port = control.port,
                      opening.count + connections.count < 24, connections[control.id] == nil,
                      opening.insert(control.id).inserted {
                Task { await open(control.id, host: host, port: port, on: ws) }
            } else {
                try await send("close", id: control.id, on: ws)
            }
        case .data(let data):
            guard data.count > 4 else { return }
            let id = data.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
            guard let connection = connections[id] else { return }
            let error = await withCheckedContinuation { continuation in
                connection.send(content: Data(data.dropFirst(4)), completion: .contentProcessed { continuation.resume(returning: $0) })
            }
            if error != nil { await close(id, on: ws) }
        @unknown default: break
        }
    }

    private func open(_ id: UInt32, host: String, port: UInt16, on ws: URLSessionWebSocketTask) async {
        let addresses = await Task.detached(priority: .utility) { Self.publicAddresses(host, port: port) }.value
        guard socket === ws, opening.remove(id) != nil else { return }
        guard let port = NWEndpoint.Port(rawValue: port), !addresses.isEmpty else { await close(id, on: ws); return }
        connect(id, addresses: ArraySlice(addresses), port: port, on: ws)
    }

    private func connect(_ id: UInt32, addresses: ArraySlice<IPv4Address>, port: NWEndpoint.Port, on ws: URLSessionWebSocketTask) {
        guard socket === ws else { return }
        guard let address = addresses.first else { Task { await close(id, on: ws) }; return }
        let connection = NWConnection(host: .ipv4(address), port: port, using: .tcp)
        connections[id] = connection
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            Task { @MainActor in
                guard let self, let connection, self.socket === ws, self.connections[id] === connection else { return }
                switch state {
                case .ready:
                    connection.stateUpdateHandler = nil
                    do {
                        try await self.send("ready", id: id, on: ws)
                        self.receive(id, from: connection, on: ws)
                    } catch { await self.close(id, on: ws) }
                case .failed, .waiting:
                    connection.cancel()
                    self.connections.removeValue(forKey: id)
                    self.connect(id, addresses: addresses.dropFirst(), port: port, on: ws)
                default: break
                }
            }
        }
        connection.start(queue: networkQueue)
    }

    private func receive(_ id: UInt32, from connection: NWConnection, on ws: URLSessionWebSocketTask) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] bytes, _, complete, error in
            Task { @MainActor in
                guard let self, self.socket === ws, self.connections[id] === connection else { return }
                do {
                    if let bytes, !bytes.isEmpty {
                        var prefix = id.bigEndian
                        var packet = withUnsafeBytes(of: &prefix) { Data($0) }
                        packet.append(bytes)
                        try await ws.send(.data(packet))
                    }
                    if complete || error != nil { await self.close(id, on: ws) }
                    else { self.receive(id, from: connection, on: ws) }
                } catch { await self.close(id, on: ws) }
            }
        }
    }

    private func close(_ id: UInt32, on ws: URLSessionWebSocketTask) async {
        guard self.socket === ws else { return }
        connections.removeValue(forKey: id)?.cancel()
        try? await self.send("close", id: id, on: ws)
    }

    nonisolated private static func publicAddresses(_ host: String, port: UInt16) -> [IPv4Address] {
        guard [80, 443, 8080, 8443].contains(port), host.utf8.count <= 253 else { return [] }
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let denied = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".ts.net"]
        guard name.contains("."), !denied.contains(where: { name.hasSuffix($0) }) else { return [] }
        var hints = addrinfo()
        hints.ai_family = AF_INET
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(name, nil, &hints, &result) == 0, let result else { return [] }
        defer { freeaddrinfo(result) }
        var addresses: [IPv4Address] = []
        var current: UnsafeMutablePointer<addrinfo>? = result
        while let node = current {
            if let raw = node.pointee.ai_addr {
                let v = raw.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                let octets = withUnsafeBytes(of: v.s_addr) { Array($0) }
                if publicIPv4(octets), let address = IPv4Address(Data(octets)), !addresses.contains(address) {
                    addresses.append(address)
                }
            }
            current = node.pointee.ai_next
        }
        return addresses
    }

    nonisolated private static func publicIPv4(_ bytes: [UInt8]) -> Bool {
        let a = bytes[0], b = bytes[1], c = bytes[2]
        if a == 0 || a == 10 || a == 127 || a >= 224 { return false }
        if a == 100 && (64...127).contains(b) { return false }
        if a == 169 && b == 254 || a == 172 && (16...31).contains(b) { return false }
        if a == 192 && (b == 168 || b == 0 && (c == 0 || c == 2) || b == 88 && c == 99) { return false }
        if a == 198 && (b == 18 || b == 19 || b == 51 && c == 100) { return false }
        return !(a == 203 && b == 0 && c == 113)
    }
}
