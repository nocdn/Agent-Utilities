import CoreLocation
import Foundation
import UIKit

/// Records the location history the server keeps for agents (`get_location_history`), and sends the arrivals and
/// departures at saved places that place triggers fire on.
///
/// Points come from significant-change monitoring and from the moving geofence (a circle of about a minute's travel
/// around the last point; leaving it wakes the app), visits from visit monitoring. All of them wake the app in the
/// background on their own; nothing here keeps the app running or raises the location pill. While awake, the app
/// takes one short precise fix (a few seconds of GPS, never in Low Power Mode). Each point, visit or place event
/// is sent while the app is awake for it anyway. Anything that can't be delivered (no network) waits in a small
/// queue on disk and goes up with the next delivery, wake or connection.
@MainActor
final class LocationHistoryRecorder {
    static let shared = LocationHistoryRecorder()

    private let queueURL: URL
    private var queue: [[String: Any]] = []
    private var flushing = false
    /// About two months of points at a typical rate; the oldest go first if the phone is offline longer.
    private let maxQueued = 5_000
    /// Fixes less accurate than this get a short precise fix while the app is awake.
    private let sharpenAbove: CLLocationAccuracy = 25
    /// At most one precise fix this often (the moving geofence wakes the app about once a minute in a car).
    private let sharpFixInterval: TimeInterval = 120
    /// Fixes worse than this are rough: a cell tower's guess when there's no GPS or Wi-Fi (the Tube), often kilometres
    /// off. They're sent, but the server (`ROUGH_ACCURACY_M`) keeps them out of routes, they never centre the moving
    /// geofence, and the app tries again for a better one.
    private let roughAbove: CLLocationAccuracy = 200
    /// GPS needs longer to find itself again after being underground.
    private let roughFixTimeout: TimeInterval = 15
    private let roughFixInterval: TimeInterval = 30
    private var lastSharpFixAt: Date?
    /// The latest point recorded, for the moving geofence's speed.
    private var lastRecorded: CLLocation?

    private enum Key {
        static let lastEventAt = "historyLastEventAt"
        static let lastUploadAt = "historyLastUploadAt"
        static let lastError = "historyLastError"
        static let roughSince = "historyRoughSince"
    }

    /// When the latest point turned out rough (or missing) and no good one has followed. Kept across relaunches, so
    /// whatever wakes the app next can try again.
    private var roughSince: Date? {
        get { AppSettings.defaults.object(forKey: Key.roughSince) as? Date }
        set { AppSettings.defaults.set(newValue, forKey: Key.roughSince) }
    }

    private init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        queueURL = support.appending(path: "history-queue.json")
        if let data = try? Data(contentsOf: queueURL),
           let saved = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
            queue = saved
        }
    }

    /// Reported to the server in hello: shown by list_devices and get_location_history, for debugging.
    var status: [String: Any] {
        let defaults = AppSettings.defaults
        var status: [String: Any] = [
            "significantChanges": LocationService.shared.isMonitoringSignificantChanges,
            "visitsMonitoring": LocationService.shared.isMonitoringVisits,
            "pending": queue.count,
            "placesMonitored": LocationService.shared.monitoredPlaceCount,
            "leash": LocationService.shared.isLeashArmed,
        ]
        status["lastEventAt"] = defaults.string(forKey: Key.lastEventAt)
        status["lastUploadAt"] = defaults.string(forKey: Key.lastUploadAt)
        status["lastError"] = defaults.string(forKey: Key.lastError)
        return status
    }

    // MARK: Recording

    /// Fixes oldest first: from significant-change monitoring (`update`) or the moving geofence (`geofence`).
    func record(_ locations: [CLLocation], source: String = "update") async {
        guard AppSettings.historyEnabled, AppSettings.isServerConfigured, locations.isEmpty == false else { return }
        let release = stayAwake("LocationHistory")
        defer { release() }

        var fixes = locations
        if let latest = fixes.last, latest.horizontalAccuracy > sharpenAbove, latest.timestamp.timeIntervalSinceNow > -120 {
            let rough = latest.horizontalAccuracy > roughAbove
            if ProcessInfo.processInfo.isLowPowerModeEnabled {
                DiagnosticsLog.log("history: Low Power Mode, keeping ±\(Int(latest.horizontalAccuracy))m")
            } else if let last = lastSharpFixAt, Date().timeIntervalSince(last) < (rough ? roughFixInterval : sharpFixInterval) {
                // Took one moments ago; this point can do without.
            } else {
                lastSharpFixAt = Date()
                if let better = await LocationService.shared.sharpFix(timeout: rough ? roughFixTimeout : 8), better.horizontalAccuracy < latest.horizontalAccuracy {
                    DiagnosticsLog.log("history: sharpened ±\(Int(latest.horizontalAccuracy))m → ±\(Int(better.horizontalAccuracy))m")
                    fixes[fixes.count - 1] = better
                } else {
                    DiagnosticsLog.log("history: no sharper fix than ±\(Int(latest.horizontalAccuracy))m")
                }
            }
        }
        // Only a fresh fix moves the geofence: on relaunch iOS first hands over its cached location, which can be
        // hours old and somewhere else. When the geofence is left, iOS also hands over the previous significant change
        // again: moving the geofence back to it would leave the phone outside, and it wouldn't fire again.
        if let latest = fixes.last, latest.timestamp.timeIntervalSinceNow > -120, latest.timestamp > lastRecorded?.timestamp ?? .distantPast {
            if latest.horizontalAccuracy > roughAbove {
                LocationService.shared.keepLeash(afterRough: latest)
                if roughSince == nil { roughSince = latest.timestamp }
            } else {
                LocationService.shared.moveLeash(to: latest, radius: leashRadius(for: latest))
                lastRecorded = latest
                roughSince = nil
            }
        }
        noteEvent()
        await deliver(fixes.map { ["type": "location", "source": source, "location": $0.agentPayload] })
    }

    /// Another try at a point that came out rough: on the server's nudge (a silent push about a minute later) and on
    /// any other wake. Does nothing when the latest point is fine.
    func retryRoughFix() async {
        guard let since = roughSince, AppSettings.historyEnabled, AppSettings.isServerConfigured else { return }
        guard Date().timeIntervalSince(since) < 3_600 else {
            // Too long ago to be worth more GPS; the next movement brings a new point anyway.
            roughSince = nil
            return
        }
        guard ProcessInfo.processInfo.isLowPowerModeEnabled == false,
              Date().timeIntervalSince(lastSharpFixAt ?? .distantPast) >= roughFixInterval else { return }
        let release = stayAwake("LocationHistoryRetry")
        defer { release() }
        lastSharpFixAt = Date()
        guard let fix = await LocationService.shared.sharpFix(timeout: roughFixTimeout), fix.horizontalAccuracy <= roughAbove else {
            DiagnosticsLog.log("history: retried a rough point, still nothing better")
            return
        }
        // A good point may have come in while this one was on its way.
        guard roughSince != nil else { return }
        DiagnosticsLog.log("history: retried a rough point → ±\(Int(fix.horizontalAccuracy))m")
        await record([fix], source: "retry")
    }

    /// Asks iOS for time to finish in the background. Call the result when done; if iOS runs out of patience first,
    /// the time is handed back (an app that keeps it is terminated).
    private func stayAwake(_ name: String) -> @MainActor () -> Void {
        let application = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        let release: @MainActor @Sendable () -> Void = {
            guard task != .invalid else { return }
            application.endBackgroundTask(task)
            task = .invalid
        }
        task = application.beginBackgroundTask(withName: name, expirationHandler: release)
        return release
    }

    /// The moving geofence was left: record where the phone is now (iOS's own fix if it's fresh, else a precise one).
    func leashExited(_ location: CLLocation?) async {
        guard AppSettings.historyEnabled, AppSettings.isServerConfigured else { return }
        if let location, location.horizontalAccuracy >= 0, location.timestamp.timeIntervalSinceNow > -60 {
            await record([location], source: "geofence")
            return
        }
        let release = stayAwake("LocationHistoryGeofence")
        defer { release() }
        lastSharpFixAt = Date()
        if let fix = await LocationService.shared.sharpFix(timeout: 8) {
            await record([fix], source: "geofence")
        } else {
            if roughSince == nil { roughSince = Date() }
            DiagnosticsLog.log("history: no fix after leaving the moving geofence; the next wake tries again")
        }
    }

    /// About a minute of travel at the current speed: ~150 m on foot, up to 1 km on a motorway.
    private func leashRadius(for location: CLLocation) -> CLLocationDistance {
        var speed = location.speed
        if speed < 0, let previous = lastRecorded {
            let seconds = location.timestamp.timeIntervalSince(previous.timestamp)
            if seconds > 10 { speed = location.distance(from: previous) / seconds }
        }
        return speed > 0 ? min(max(speed * 60, 150), 1_000) : 200
    }

    /// Arriving at or leaving a saved place ("arrive"/"leave"), or which side of it the phone is on ("inside"/"outside").
    /// Sent whether or not location history is on: place triggers need it.
    func recordPlace(_ placeID: String, kind: String, location: CLLocation?) async {
        guard AppSettings.isServerConfigured else { return }
        let application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "PlaceEvent")
        defer { if task != .invalid { application.endBackgroundTask(task) } }
        let name = PlacesStore.shared.place(id: placeID)?.name ?? ""
        noteEvent()
        await deliver([["type": "place", "kind": kind, "place": ["id": placeID, "name": name], "timestamp": ISO8601DateFormatter().string(from: Date())]])
        // A crossing is also a good moment for a history point.
        if kind == "arrive" || kind == "leave", let location, location.horizontalAccuracy >= 0, location.timestamp.timeIntervalSinceNow > -60 {
            await record([location], source: "geofence")
        }
    }

    /// A visit as iOS reported it (`CLVisit` can't be created outside Core Location, so tests use this).
    struct Visit {
        var coordinate: CLLocationCoordinate2D
        var accuracy: CLLocationAccuracy
        /// Nil when iOS didn't see the arrival.
        var arrival: Date?
        /// Nil while the user is still there.
        var departure: Date?

        init(coordinate: CLLocationCoordinate2D, accuracy: CLLocationAccuracy, arrival: Date?, departure: Date?) {
            self.coordinate = coordinate
            self.accuracy = accuracy
            self.arrival = arrival
            self.departure = departure
        }

        init(_ visit: CLVisit) {
            self.init(
                coordinate: visit.coordinate,
                accuracy: visit.horizontalAccuracy,
                arrival: visit.arrivalDate == .distantPast ? nil : visit.arrivalDate,
                departure: visit.departureDate == .distantFuture ? nil : visit.departureDate
            )
        }
    }

    /// iOS reports a visit twice: on arrival (no departure yet) and on departure. The server joins them.
    func record(_ visit: CLVisit) async {
        await record(Visit(visit))
    }

    func record(_ visit: Visit) async {
        guard AppSettings.historyEnabled, AppSettings.isServerConfigured else { return }
        let application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "LocationHistoryVisit")
        defer { if task != .invalid { application.endBackgroundTask(task) } }

        var payload: [String: Any] = [
            "latitude": visit.coordinate.latitude,
            "longitude": visit.coordinate.longitude,
            "horizontalAccuracy": visit.accuracy,
        ]
        if let arrival = visit.arrival { payload["arrival"] = ISO8601DateFormatter().string(from: arrival) }
        if let departure = visit.departure { payload["departure"] = ISO8601DateFormatter().string(from: departure) }
        // Name the place (Apple Maps), so agents read "Tesco Express" rather than coordinates.
        let place = CLLocation(latitude: visit.coordinate.latitude, longitude: visit.coordinate.longitude)
        if let address = await LocationService.shared.address(for: place, timeout: 4) {
            payload["address"] = address.dictionary
            if let name = address.name, name != address.short, name != address.full { payload["name"] = name }
        } else {
            DiagnosticsLog.log("history: couldn't name the visit's place")
        }
        noteEvent()
        await deliver([["type": "visit", "visit": payload]])
        await retryRoughFix()
    }

    /// Sends anything still queued (on wake and when the socket connects).
    func flush() async {
        guard queue.isEmpty == false, AppSettings.isServerConfigured else { return }
        let application = UIApplication.shared
        let task = application.beginBackgroundTask(withName: "LocationHistoryFlush")
        defer { if task != .invalid { application.endBackgroundTask(task) } }
        await deliver([])
    }

    /// Forgets what's queued (the owner deleted their history).
    func clearQueue() {
        queue.removeAll()
        save()
        AppSettings.defaults.removeObject(forKey: Key.lastError)
    }

    // MARK: Delivery

    private func deliver(_ messages: [[String: Any]]) async {
        if messages.isEmpty == false {
            queue.append(contentsOf: messages)
            if queue.count > maxQueued {
                let dropped = queue.count - maxQueued
                queue.removeFirst(dropped)
                DiagnosticsLog.log("history: queue full, dropped the \(dropped) oldest")
            }
            save()
        }
        // A delivery already running picks up what was just queued.
        guard flushing == false, queue.isEmpty == false else { return }
        flushing = true
        defer { flushing = false }
        var saidHello = false
        var retries = 0
        while queue.isEmpty == false {
            let batch = Array(queue.prefix(200))
            switch await DeviceAPI.postBatch(batch) {
            case .unknownDevice where saidHello == false:
                // A fresh install whose first fix beat its hello to the server.
                saidHello = true
                DiagnosticsLog.log("history: server doesn't know this device yet, saying hello first")
                await AgentConnection.shared.sendStatus()
                try? await Task.sleep(for: .milliseconds(500))
            case .unknownDevice:
                AppSettings.defaults.set("server doesn't know this device", forKey: Key.lastError)
                DiagnosticsLog.log("history: server doesn't know this device, \(queue.count) queued")
                return
            case .delivered(let rejected):
                queue.removeFirst(min(batch.count, queue.count))
                save()
                let defaults = AppSettings.defaults
                defaults.set(ISO8601DateFormatter().string(from: Date()), forKey: Key.lastUploadAt)
                if rejected > 0 {
                    defaults.set("server rejected \(rejected) item(s)", forKey: Key.lastError)
                } else {
                    defaults.removeObject(forKey: Key.lastError)
                }
                DiagnosticsLog.log("history: sent \(batch.count)\(rejected > 0 ? " (\(rejected) rejected)" : ""), \(queue.count) left")
            case .failed(let reason):
                // Arrivals and departures fire triggers: worth two more tries while the app is still awake.
                if retries < 2, batch.contains(where: { $0["type"] as? String == "place" }) {
                    retries += 1
                    DiagnosticsLog.log("history: upload failed (\(reason)), retrying a place event")
                    try? await Task.sleep(for: .seconds(Double(3 * retries)))
                    continue
                }
                AppSettings.defaults.set(reason, forKey: Key.lastError)
                DiagnosticsLog.log("history: upload failed (\(reason)), \(queue.count) queued")
                return
            }
        }
    }

    private func noteEvent() {
        AppSettings.defaults.set(ISO8601DateFormatter().string(from: Date()), forKey: Key.lastEventAt)
    }

    private func save() {
        guard let data = try? JSONSerialization.data(withJSONObject: queue) else { return }
        try? data.write(to: queueURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

extension CLLocation {
    /// The JSON the server expects for a fix.
    var agentPayload: [String: Any] {
        var result: [String: Any] = [
            "latitude": coordinate.latitude,
            "longitude": coordinate.longitude,
            "horizontalAccuracy": horizontalAccuracy,
            "altitude": altitude,
            "verticalAccuracy": verticalAccuracy,
            "timestamp": ISO8601DateFormatter().string(from: timestamp),
        ]
        if speed >= 0 { result["speed"] = speed }
        if course >= 0 { result["course"] = course }
        return result
    }
}
