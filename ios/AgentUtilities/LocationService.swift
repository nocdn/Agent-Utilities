import CoreLocation
import MapKit

enum LocationError: LocalizedError {
    case notDetermined
    case denied
    case restricted
    case unavailable
    case timeout

    var code: String {
        switch self {
        case .notDetermined: return "not_determined"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .unavailable: return "unavailable"
        case .timeout: return "timeout"
        }
    }

    var errorDescription: String? {
        switch self {
        case .notDetermined: return "Location access has not been granted yet."
        case .denied: return "Location access for Agent Utilities is turned off in Settings."
        case .restricted: return "Location access is restricted on this device."
        case .unavailable: return "The device could not determine its location."
        case .timeout: return "Timed out waiting for a location fix."
        }
    }
}

struct LocationAddress {
    var full: String?
    var short: String?
    var city: String?
    var country: String?

    var dictionary: [String: String] {
        var result: [String: String] = [:]
        result["full"] = full
        result["short"] = short
        result["city"] = city
        result["country"] = country
        return result
    }
}

/// Wraps CLLocationManager: authorization, one-shot fresh fixes for agent requests,
/// and an optional low-power background session that keeps the app reachable.
@MainActor
final class LocationService: NSObject, ObservableObject {
    static let shared = LocationService()

    @Published private(set) var authorization: CLAuthorizationStatus
    @Published private(set) var accuracyAuthorization: CLAccuracyAuthorization
    @Published private(set) var lastLocation: CLLocation?

    /// Called for every location delivered by the background session.
    var onBackgroundUpdate: ((CLLocation) -> Void)?
    var onAuthorizationChange: (() -> Void)?

    private let manager = CLLocationManager()
    private var waiters: [UUID: Waiter] = [:]
    private var isBackgroundSessionRunning = false
    /// Tells iOS the app has an ongoing location activity, which keeps it running in the background.
    /// Must be created while the app is in the foreground.
    private var backgroundActivity: CLBackgroundActivitySession?
    private var wantsAlwaysUpgrade = false

    private struct Waiter {
        let continuation: CheckedContinuation<CLLocation, Error>
        let startedAt: Date
        var best: CLLocation?
    }

    /// A fix this accurate ends a request immediately; otherwise the best fix within the timeout wins.
    private let goodEnoughAccuracy: CLLocationAccuracy = 20

    override init() {
        authorization = manager.authorizationStatus
        accuracyAuthorization = manager.accuracyAuthorization
        super.init()
        manager.delegate = self
        manager.pausesLocationUpdatesAutomatically = false
        manager.activityType = .other
    }

    var authorizationDescription: String {
        switch authorization {
        case .authorizedAlways: return "always"
        case .authorizedWhenInUse: return "whenInUse"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    var accuracyDescription: String {
        accuracyAuthorization == .fullAccuracy ? "full" : "reduced"
    }

    var isAuthorized: Bool {
        authorization == .authorizedAlways || authorization == .authorizedWhenInUse
    }

    // MARK: Authorization

    /// Asks for When In Use first, then upgrades to Always (iOS only shows the Always prompt after When In Use).
    func requestAuthorization() {
        switch manager.authorizationStatus {
        case .notDetermined:
            wantsAlwaysUpgrade = true
            manager.requestWhenInUseAuthorization()
        case .authorizedWhenInUse:
            manager.requestAlwaysAuthorization()
        default:
            break
        }
    }

    // MARK: Background session

    /// Starts or stops the low-power background session to match the user's settings.
    func applyMode() {
        let wantsBackground = AppSettings.sharingEnabled && AppSettings.backgroundEnabled && isAuthorized
        DiagnosticsLog.log("applyMode background=\(wantsBackground) auth=\(authorizationDescription) sharing=\(AppSettings.sharingEnabled)")
        if wantsBackground {
            manager.allowsBackgroundLocationUpdates = true
            manager.showsBackgroundLocationIndicator = authorization == .authorizedWhenInUse
            manager.startMonitoringSignificantLocationChanges()
            isBackgroundSessionRunning = true
            if backgroundActivity == nil {
                backgroundActivity = CLBackgroundActivitySession()
            }
        } else {
            manager.stopMonitoringSignificantLocationChanges()
            isBackgroundSessionRunning = false
            backgroundActivity?.invalidate()
            backgroundActivity = nil
        }
        updateEngine()
    }

    /// Picks the accuracy the manager should run at for the current waiters and mode.
    private func updateEngine() {
        if waiters.isEmpty == false {
            manager.desiredAccuracy = kCLLocationAccuracyBest
            manager.distanceFilter = kCLDistanceFilterNone
            manager.startUpdatingLocation()
        } else if isBackgroundSessionRunning {
            manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
            manager.distanceFilter = 50
            manager.startUpdatingLocation()
        } else {
            manager.stopUpdatingLocation()
            manager.allowsBackgroundLocationUpdates = false
        }
    }

    // MARK: Fresh fixes

    func freshLocation(timeout: TimeInterval = 12) async throws -> CLLocation {
        switch manager.authorizationStatus {
        case .notDetermined: throw LocationError.notDetermined
        case .denied: throw LocationError.denied
        case .restricted: throw LocationError.restricted
        default: break
        }

        if let recent = lastLocation,
           abs(recent.timestamp.timeIntervalSinceNow) < 3,
           recent.horizontalAccuracy >= 0,
           recent.horizontalAccuracy <= goodEnoughAccuracy {
            return recent
        }

        let id = UUID()
        return try await withCheckedThrowingContinuation { continuation in
            waiters[id] = Waiter(continuation: continuation, startedAt: Date())
            updateEngine()
            manager.requestLocation()
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(timeout))
                self?.finishWaiter(id, error: LocationError.timeout)
            }
        }
    }

    private func finishWaiter(_ id: UUID, error: Error? = nil) {
        guard let waiter = waiters.removeValue(forKey: id) else { return }
        if let best = waiter.best {
            waiter.continuation.resume(returning: best)
        } else {
            waiter.continuation.resume(throwing: error ?? LocationError.unavailable)
        }
        updateEngine()
    }

    private func handle(_ locations: [CLLocation]) {
        guard let latest = locations.last else { return }
        lastLocation = latest

        for (id, var waiter) in waiters {
            for location in locations where location.horizontalAccuracy >= 0 {
                // Ignore cached fixes from well before the request started.
                guard location.timestamp > waiter.startedAt.addingTimeInterval(-5) else { continue }
                if waiter.best == nil || location.horizontalAccuracy < waiter.best!.horizontalAccuracy {
                    waiter.best = location
                }
            }
            waiters[id] = waiter
            if let best = waiter.best, best.horizontalAccuracy <= goodEnoughAccuracy {
                finishWaiter(id)
            }
        }

        if waiters.isEmpty, isBackgroundSessionRunning {
            DiagnosticsLog.log("background update ±\(Int(latest.horizontalAccuracy))m")
            onBackgroundUpdate?(latest)
        }
    }

    private func failAll(with error: Error) {
        for id in Array(waiters.keys) {
            finishWaiter(id, error: error)
        }
    }

    // MARK: Reverse geocoding

    func address(for location: CLLocation, timeout: TimeInterval = 3) async -> LocationAddress? {
        await withTaskGroup(of: LocationAddress?.self) { group in
            group.addTask {
                guard let request = MKReverseGeocodingRequest(location: location),
                      let item = try? await request.mapItems.first else { return nil }
                return LocationAddress(
                    full: item.address?.fullAddress,
                    short: item.address?.shortAddress,
                    city: item.addressRepresentations?.cityWithContext,
                    country: item.addressRepresentations?.regionName
                )
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(timeout))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }
}

extension LocationService: CLLocationManagerDelegate {
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        Task { @MainActor in self.handle(locations) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        let clError = (error as? CLError)?.code
        Task { @MainActor in
            DiagnosticsLog.log("location error: \(error.localizedDescription)")
            switch clError {
            case .denied: self.failAll(with: LocationError.denied)
            case .locationUnknown: break // Temporary; Core Location keeps trying.
            default: break
            }
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        let accuracy = manager.accuracyAuthorization
        Task { @MainActor in
            DiagnosticsLog.log("authorization changed: \(status.rawValue) accuracy: \(accuracy.rawValue)")
            self.authorization = status
            self.accuracyAuthorization = accuracy
            if status == .authorizedWhenInUse, self.wantsAlwaysUpgrade {
                self.wantsAlwaysUpgrade = false
                manager.requestAlwaysAuthorization()
            }
            if status == .denied || status == .restricted {
                self.failAll(with: status == .denied ? LocationError.denied : LocationError.restricted)
            }
            self.applyMode()
            self.onAuthorizationChange?()
        }
    }
}
