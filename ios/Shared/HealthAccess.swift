import Foundation
import HealthKit

/// Permission, the lock and errors around Health. iOS keeps Health data encrypted: it can't be read once the phone has
/// been locked for ten minutes, by anyone. Nothing read here is kept, on the phone or on the server.
enum HealthAccess {
    static let store = HKHealthStore()

    /// iOS never says which types the owner allowed (those just look empty), only whether they were asked.
    static var wasAsked: Bool {
        get { AppSettings.defaults.bool(forKey: SettingsKey.healthAsked) }
        set { AppSettings.defaults.set(newValue, forKey: SettingsKey.healthAsked) }
    }

    static var authorizationDescription: String {
        guard HKHealthStore.isHealthDataAvailable() else { return "unavailable" }
        return wasAsked ? "asked" : "not_determined"
    }

    /// Whether the Health sheet has something the owner hasn't answered yet: at first, and when an update adds types.
    static func needsAsking() async -> Bool {
        guard HKHealthStore.isHealthDataAvailable() else { return false }
        let status = try? await store.statusForAuthorizationRequest(toShare: [], read: HealthCatalog.readTypes)
        if status == .unnecessary { wasAsked = true }
        return status == .shouldRequest
    }

    /// Shows iOS's Health sheet (only in the app, in the foreground). Does nothing when everything was answered before.
    static func request() async throws {
        try await store.requestAuthorization(toShare: [], read: HealthCatalog.readTypes)
        wasAsked = true
    }

    /// Medications and prescriptions are shared one by one, in sheets of their own that show every time.
    static func requestMedications() async throws {
        try await store.requestPerObjectReadAuthorization(for: .userAnnotatedMedicationType(), predicate: nil)
    }

    static func requestPrescriptions() async throws {
        try await store.requestPerObjectReadAuthorization(for: .visionPrescriptionType(), predicate: nil)
    }

    static func check(interactive: Bool) async throws {
        guard AppSettings.healthEnabled else {
            throw CommandError(code: "feature_disabled", message: "Health access is turned off in the Agent Utilities app (Settings → Agent Access → Health).")
        }
        guard HKHealthStore.isHealthDataAvailable() else {
            throw CommandError(code: "unavailable", message: "Health data isn't available on this device.")
        }
        #if DEBUG
        if AppSettings.defaults.bool(forKey: "testHealthLocked") { throw locked }
        #endif
        if wasAsked { return }
        guard await needsAsking() else { return }
        guard interactive else {
            throw CommandError(code: "permission_needed", message: "Health access hasn't been granted yet. The owner was asked to open the app to allow it.", feature: "Health")
        }
        do {
            try await request()
        } catch {
            throw CommandError(code: "denied", message: "The owner did not allow access to Health.")
        }
    }

    static let locked = CommandError(code: "locked", message: "Health data can't be read while the iPhone is locked: iOS encrypts it about 10 minutes after locking. It works again as soon as the owner unlocks the phone.")

    /// Runs one Health query. Types the owner didn't share, or was never asked about, read as empty, as iOS intends.
    static func read<T>(or empty: T, _ query: () async throws -> T) async throws -> T {
        do {
            return try await query()
        } catch let error as HKError {
            switch error.code {
            case .errorDatabaseInaccessible: throw locked
            case .errorNoData, .errorAuthorizationNotDetermined, .errorAuthorizationDenied, .errorRequiredAuthorizationDenied: return empty
            default: throw CommandError(code: "failed", message: "Health couldn't answer: \(error.localizedDescription)")
            }
        }
    }

    /// Ends work that takes longer than an agent (or iOS, in the notification extension) would wait.
    static func withDeadline(_ seconds: Double, _ work: @escaping () async throws -> [String: Any]) async throws -> [String: Any] {
        final class Once: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<[String: Any], Error>?
            init(_ continuation: CheckedContinuation<[String: Any], Error>) { self.continuation = continuation }
            func finish(_ result: Result<[String: Any], Error>) {
                let waiting = lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
                    defer { continuation = nil }
                    return continuation
                }
                waiting?.resume(with: result)
            }
        }
        return try await withCheckedThrowingContinuation { continuation in
            let once = Once(continuation)
            let task = Task {
                do { once.finish(.success(try await work())) } catch { once.finish(.failure(error)) }
            }
            Task {
                try? await Task.sleep(for: .seconds(seconds))
                task.cancel()
                once.finish(.failure(CommandError(code: "timeout", message: "Health took too long to answer. Ask for a shorter period, fewer types or a larger bucket.")))
            }
        }
    }
}

/// A period to read, in the phone's time zone.
struct HealthRange {
    var start: Date
    var end: Date
    static var calendar: Calendar { Calendar.current }

    var seconds: TimeInterval { end.timeIntervalSince(start) }
    /// Samples that began in the period.
    var predicate: NSPredicate { HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate) }
    /// Samples with any part in the period.
    var overlapping: NSPredicate { HKQuery.predicateForSamples(withStart: start, end: end, options: []) }

    /// `start`/`end` (a bare date means the whole day), or `days` back including today. Never reaches into the future.
    init(_ params: [String: Any], defaultDays: Int, maxDays: Int? = nil) throws {
        let calendar = Self.calendar, now = Date()
        let end = try (params["end"] as? String).map { text -> Date in
            let parsed = try Dates.parseOrThrow(text, field: "end")
            return parsed.allDay ? calendar.date(byAdding: .day, value: 1, to: parsed.date)! : parsed.date
        } ?? now
        let start: Date
        if let text = params["start"] as? String {
            start = try Dates.parseOrThrow(text, field: "start").date
        } else {
            let days = min(max(JSONNumber.int(params["days"]) ?? defaultDays, 1), 36_500)
            // The last moment of the period decides its last day: midnight belongs to the day before.
            let lastDay = calendar.startOfDay(for: min(end, now).addingTimeInterval(-1))
            start = calendar.date(byAdding: .day, value: 1 - days, to: lastDay)!
        }
        guard start < end else { throw CommandError.invalid("start must be before end.") }
        guard start < now else { throw CommandError.invalid("That period is in the future.") }
        self.start = start
        self.end = min(end, now)
        if let maxDays, seconds > Double(maxDays) * 86_400 + 90_000 {
            throw CommandError.invalid("At most \(maxDays) days at a time. For longer periods use query_health_data with a week or month bucket, or ask in parts.")
        }
    }

    init(start: Date, end: Date) {
        self.start = start
        self.end = end
    }

    /// Every calendar day touched, as its first moment.
    var days: [Date] {
        var days: [Date] = [], day = Self.calendar.startOfDay(for: start)
        while day < end {
            days.append(day)
            day = Self.calendar.date(byAdding: .day, value: 1, to: day)!
        }
        return days
    }

    var description: [String: Any] { ["start": Dates.iso(start), "end": Dates.iso(end), "time_zone": TimeZone.current.identifier] }
}

/// Times and numbers as agents get them: short, because a long answer costs them.
enum HealthFormat {
    private static func formatter(_ format: String) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = .autoupdatingCurrent
        formatter.dateFormat = format
        return formatter
    }
    private static let minuteFormatter = formatter("yyyy-MM-dd HH:mm")
    private static let secondFormatter = formatter("yyyy-MM-dd HH:mm:ss")
    private static let dayFormatter = formatter("yyyy-MM-dd")
    private static let monthFormatter = formatter("yyyy-MM")
    private static let clockFormatter = formatter("HH:mm")

    static func minute(_ date: Date) -> String { minuteFormatter.string(from: date) }
    static func second(_ date: Date) -> String { secondFormatter.string(from: date) }
    static func day(_ date: Date) -> String { dayFormatter.string(from: date) }
    static func month(_ date: Date) -> String { monthFormatter.string(from: date) }
    static func clock(_ date: Date) -> String { clockFormatter.string(from: date) }

    /// About three significant figures, and whole numbers without a ".0".
    static func number(_ value: Double) -> Any {
        guard value.isFinite else { return NSNull() }
        let size = abs(value)
        let factor = pow(10.0, size >= 1000 ? 0 : size >= 100 ? 1 : size >= 1 ? 2 : 4)
        let rounded = (value * factor).rounded() / factor
        return rounded == rounded.rounded() ? Int(rounded) as Any : rounded
    }

    static func minutes(_ seconds: TimeInterval) -> Any { number((seconds / 6).rounded() / 10) }

    /// Seconds per kilometre (or mile) as "5:12".
    static func pace(_ seconds: Double) -> String {
        let total = Int(seconds.rounded())
        return total >= 3600 ? String(format: "%d:%02d:%02d", total / 3600, total % 3600 / 60, total % 60) : String(format: "%d:%02d", total / 60, total % 60)
    }

    /// HealthKit metadata: "HKWeatherTemperature: 54 degF" → "weather_temperature": "54 degF".
    static func metadata(_ metadata: [String: Any]?) -> [String: Any]? {
        guard let metadata, metadata.isEmpty == false else { return nil }
        var result: [String: Any] = [:]
        for (key, value) in metadata {
            // Bookkeeping between apps, of no use to anyone reading.
            if ["HKMetadataKeySyncIdentifier", "HKMetadataKeySyncVersion", "HKExternalUUID", "HKDigitalSignature"].contains(key) { continue }
            let name = HealthCatalog.snake(key.replacingOccurrences(of: "^(HKMetadataKey|_?HKPrivate|HK)", with: "", options: .regularExpression))
            switch value {
            case let value as HKQuantity: result[name] = "\(value)"
            case let value as Date: result[name] = second(value)
            case let value as NSNumber: result[name] = value
            case let value as String: result[name] = String(value.prefix(300))
            default: continue
            }
        }
        return result.isEmpty ? nil : result
    }
}

extension Dictionary where Key == String, Value == Any {
    /// Sets a value unless it's nil, so absent data is left out instead of shown as null.
    mutating func put(_ key: String, _ value: Any?) {
        if let value { self[key] = value }
    }
}

/// Numbers in an agent's parameters, which can arrive as numbers or text.
enum JSONNumber {
    static func int(_ value: Any?) -> Int? {
        let number = (value as? NSNumber)?.doubleValue ?? (value as? String).flatMap(Double.init)
        return number.flatMap { $0.isFinite && abs($0) < 1e9 ? Int($0) : nil }
    }
}
