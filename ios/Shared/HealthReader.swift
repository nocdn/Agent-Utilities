import CoreLocation
import Foundation
import HealthKit

/// Agents' questions about Health and Fitness, answered live from the phone. Read-only. Runs in the app and in the
/// notification extension, which has little memory: big reads are paged, thinned or left to HealthKit's own statistics.
enum HealthReader {
    static let commands: Set<String> = [
        "list_health_data", "get_health_summary", "query_health_data", "get_workouts", "get_workout", "get_sleep", "get_health_profile",
    ]
    static let thread = "health-access"
    /// Alerts asking the owner to unlock the phone: only the latest is kept, until Health can be read again.
    static let unlockThread = "health-unlock"

    static func run(_ command: String, params: [String: Any], interactive: Bool) async throws -> [String: Any] {
        try await HealthAccess.check(interactive: interactive)
        return try await HealthAccess.withDeadline(24) {
            var result: [String: Any]
            switch command {
            case "list_health_data": result = try await list(params)
            case "get_health_summary": result = try await summary(params)
            case "query_health_data": result = try await query(params)
            case "get_workouts": result = try await HealthWorkouts.list(params)
            case "get_workout": result = try await HealthWorkouts.detail(params)
            case "get_sleep": result = try await HealthSleep.list(params)
            case "get_health_profile": result = try await profile()
            default: throw CommandError(code: "unknown_command", message: "This version of the app doesn't support \(command). Update Agent Utilities.")
            }
            // Otherwise a year's question answered with a month of data looks like a year of nothing.
            if let since = await limitedSince(["steps", "heart_rate", "sleep", "workouts"].map(HealthCatalog.named)).values.max() {
                result["shared_since"] = HealthFormat.day(since)
                result["sharing_note"] = "The owner shares Health data only from this day on. For older data they can change it in the Health app: their picture → Apps → Agent Utilities."
            }
            return result
        }
    }

    /// What a request is about, for notifications: "your heart rate and steps". Never the data itself.
    static func subject(_ command: String, params: [String: Any]) -> String {
        switch command {
        case "get_workouts", "get_workout": return "your workouts"
        case "get_sleep": return "your sleep"
        case "get_health_profile": return "your health profile"
        case "query_health_data":
            let types = (params["types"] as? [String] ?? []).compactMap { try? HealthCatalog.find($0) }
            // Notifications show on the lock screen, where others can read them.
            let personal: Set<String> = ["reproductive", "mindfulness", "medications", "symptoms"]
            guard types.isEmpty == false, types.contains(where: { personal.contains($0.group) }) == false else { return "your health data" }
            let names = types.map { $0.name.replacingOccurrences(of: "_", with: " ") }
            return "your " + (names.count > 3 ? names.prefix(3).joined(separator: ", ") + " and more" : ListFormatter.localizedString(byJoining: names))
        default: return "a summary of your health data"
        }
    }

    // MARK: Queries

    static func samples(_ type: HKSampleType, _ predicate: NSPredicate?, limit: Int? = nil, oldestFirst: Bool = false) async throws -> [HKSample] {
        try await HealthAccess.read(or: []) {
            try await HKSampleQueryDescriptor(
                predicates: [.sample(type: type, predicate: predicate)],
                sortDescriptors: [SortDescriptor(\.startDate, order: oldestFirst ? .forward : .reverse)],
                limit: limit
            ).result(for: HealthAccess.store)
        }
    }

    /// Every sample in a period, newest first, a page at a time: years of samples don't fit in the extension's memory at
    /// once. `work` returns false to stop.
    static func forEach(_ type: HKSampleType, _ range: HealthRange, _ predicate: @escaping (HealthRange) -> NSPredicate, page: Int = 1000, _ work: ([HKSample]) async throws -> Bool) async throws {
        var end = range.end, seen: Set<UUID> = []
        while range.start < end {
            let found = try await samples(type, predicate(HealthRange(start: range.start, end: end)), limit: page)
            let fresh = found.filter { seen.contains($0.uuid) == false }
            guard fresh.isEmpty == false, try await work(fresh), found.count == page, let last = found.last else { return }
            // Samples can share a start time, so the next page starts with the ones at this edge and skips them.
            seen = Set(found.filter { $0.startDate == last.startDate }.map(\.uuid))
            end = last.startDate.addingTimeInterval(0.001)
        }
    }

    static func options(_ type: HealthType) -> HKStatisticsOptions {
        type.isCumulative ? .cumulativeSum : [.discreteAverage, .discreteMin, .discreteMax]
    }

    /// One figure for a whole period. HealthKit counts a walk once when the watch and the phone both recorded it.
    static func statistics(_ type: HealthType, _ predicate: NSPredicate) async throws -> HKStatistics? {
        guard let quantityType = type.quantityType else { return nil }
        return try await HealthAccess.read(or: nil) {
            try await HKStatisticsQueryDescriptor(predicate: .quantitySample(type: quantityType, predicate: predicate), options: options(type)).result(for: HealthAccess.store)
        }
    }

    /// The same per bucket, leaving out buckets without data.
    static func statistics(_ type: HealthType, _ range: HealthRange, every interval: DateComponents, from anchor: Date, _ predicate: NSPredicate? = nil) async throws -> [HKStatistics] {
        guard let quantityType = type.quantityType else { return [] }
        return try await HealthAccess.read(or: []) {
            try await HKStatisticsCollectionQueryDescriptor(
                predicate: .quantitySample(type: quantityType, predicate: predicate ?? range.overlapping),
                options: options(type), anchorDate: anchor, intervalComponents: interval
            ).result(for: HealthAccess.store).statistics().filter { $0.endDate > range.start && $0.startDate < range.end }
        }
    }

    static func average(_ statistics: HKStatistics?, _ type: HealthType) -> Double? { statistics?.averageQuantity().map(type.value) }
    static func total(_ statistics: HKStatistics?, _ type: HealthType) -> Double? { statistics?.sumQuantity().map(type.value) }

    /// Runs work for each item, a few at a time, keeping the order.
    static func each<Item, Output>(_ items: [Item], atOnce: Int = 8, _ work: @escaping (Item) async throws -> Output) async throws -> [Output] {
        try await withThrowingTaskGroup(of: (Int, Output).self) { group in
            var results = [Output?](repeating: nil, count: items.count), next = 0
            func add() {
                guard next < items.count else { return }
                let index = next, item = items[next]
                next += 1
                group.addTask { (index, try await work(item)) }
            }
            for _ in 0..<atOnce { add() }
            while let (index, output) = try await group.next() {
                results[index] = output
                add()
            }
            return results.map { $0! }
        }
    }

    static func source(_ object: HKObject) -> String { object.sourceRevision.source.name }

    // MARK: What there is

    private static func list(_ params: [String: Any]) async throws -> [String: Any] {
        let group = (params["group"] as? String).map(HealthCatalog.normalised)
        let types = HealthCatalog.all.filter { group == nil || HealthCatalog.normalised($0.group) == group }
        guard types.isEmpty == false else {
            throw CommandError.invalid("There's no group “\(params["group"] ?? "")”. Groups: \(Set(HealthCatalog.all.map(\.group)).sorted().joined(separator: ", ")).")
        }
        let limits = await limitedSince(types)
        let found = try await each(types, atOnce: 12) { type -> [Any]? in
            var latest: Any = NSNull(), value: Any = NSNull(), since: Any = NSNull()
            switch type.name {
            case "medications":
                let medications = try await medications()
                guard medications.isEmpty == false else { return nil }
                value = medications.count
            case "activity_rings":
                guard let last = try await rings(HealthRange(start: Date().addingTimeInterval(-60 * 86_400), end: Date())).last?["date"] else { return nil }
                latest = last
            default:
                guard let sampleType = type.sampleType, let last = try await samples(sampleType, nil, limit: 1).first else { return nil }
                latest = HealthFormat.minute(last.startDate)
                if let first = try await samples(sampleType, nil, limit: 1, oldestFirst: true).first { since = HealthFormat.day(first.startDate) }
                if let quantity = (last as? HKQuantitySample)?.quantity { value = HealthFormat.number(type.value(quantity)) }
                if let sample = last as? HKCategorySample, let name = type.values[sample.value] { value = name }
            }
            return [type.name, type.kind == .quantity ? type.label : type.kind == .category ? "event" : "record", value, latest, since]
        }
        var groups: [String: [[Any]]] = [:]
        for (type, row) in zip(types, found) { if let row { groups[type.group, default: []].append(row) } }
        var result: [String: Any] = [
            "columns": ["name", "unit", "latest_value", "latest", "since"],
            "types": groups,
            "no_data": zip(types, found).filter { $0.1 == nil }.map(\.0.name),
            "note": "no_data means nothing recorded or not shared: iOS doesn't tell apps which. Read types with query_health_data, workouts with get_workouts, sleep with get_sleep.",
            "time_zone": TimeZone.current.identifier,
        ]
        let limited = Set(limits.values.map(HealthFormat.day))
        if limited.isEmpty == false, let day = limited.max() { result["shared_since"] = day }
        return result
    }

    /// Since iOS 27 the owner can share only recent data of a type: from when, for those types.
    private static func limitedSince(_ types: [HealthType]) async -> [HKObjectType: Date] {
        guard #available(iOS 27.0, *) else { return [:] }
        let asked = Set(types.map(\.objectType)).intersection(HealthCatalog.readTypes)
        return (try? await HealthAccess.store.earliestAuthorizedSampleDate(for: asked)) ?? [:]
    }

    // MARK: Any type, any period

    private enum Bucket: String, CaseIterable {
        case raw, minute, fiveMinutes = "5min", quarterHour = "15min", hour, day, week, month, year, total

        var components: DateComponents {
            switch self {
            case .minute: return DateComponents(minute: 1)
            case .fiveMinutes: return DateComponents(minute: 5)
            case .quarterHour: return DateComponents(minute: 15)
            case .hour: return DateComponents(hour: 1)
            case .day, .raw, .total: return DateComponents(day: 1)
            case .week: return DateComponents(day: 7)
            case .month: return DateComponents(month: 1)
            case .year: return DateComponents(year: 1)
            }
        }

        /// A bucket's usual length, to foresee how many there will be.
        var seconds: Double {
            switch self {
            case .minute: return 60
            case .fiveMinutes: return 300
            case .quarterHour: return 900
            case .hour: return 3600
            case .week: return 7 * 86_400
            case .month: return 30 * 86_400
            case .year: return 365 * 86_400
            default: return 86_400
            }
        }

        func start(of date: Date, in range: HealthRange) -> Date {
            let calendar = HealthRange.calendar
            switch self {
            case .raw, .total: return range.start
            case .week: return calendar.dateInterval(of: .weekOfYear, for: date)!.start
            case .month: return calendar.dateInterval(of: .month, for: date)!.start
            case .year: return calendar.dateInterval(of: .year, for: date)!.start
            case .day: return calendar.startOfDay(for: date)
            default:
                let day = calendar.startOfDay(for: date)
                return day.addingTimeInterval((date.timeIntervalSince(day) / seconds).rounded(.down) * seconds)
            }
        }

        func label(_ date: Date) -> String {
            switch self {
            case .raw: return HealthFormat.second(date)
            case .day, .week, .total: return HealthFormat.day(date)
            case .month: return HealthFormat.month(date)
            case .year: return String(HealthFormat.month(date).prefix(4))
            default: return HealthFormat.minute(date)
            }
        }

        static func fitting(_ range: HealthRange) -> Bucket {
            let days = range.seconds / 86_400
            return days <= 2 ? .hour : days <= 93 ? .day : days <= 731 ? .week : .month
        }
    }

    private static func query(_ params: [String: Any]) async throws -> [String: Any] {
        let names = params["types"] as? [String] ?? (params["types"] as? String).map { $0.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) } } ?? []
        guard names.isEmpty == false else { throw CommandError.invalid("types is required, e.g. [\"heart_rate\", \"steps\"]. list_health_data shows what there is.") }
        guard names.count <= 20 else { throw CommandError.invalid("At most 20 types at a time.") }
        let types = try names.map(HealthCatalog.find)
        let range = try HealthRange(params, defaultDays: 7)
        let bucket: Bucket
        if let name = params["bucket"] as? String, name != "auto" {
            guard let known = Bucket(rawValue: name) else {
                throw CommandError.invalid("bucket must be one of: auto, \(Bucket.allCases.map(\.rawValue).joined(separator: ", ")).")
            }
            bucket = known
        } else {
            bucket = .fitting(range)
        }
        let limit = min(max(JSONNumber.int(params["limit"]) ?? 500, 1), 5000)
        if bucket != .raw, bucket != .total, range.seconds / bucket.seconds > 20_000 {
            throw CommandError.invalid("That's more than 20,000 \(bucket.rawValue) buckets. Use a larger bucket or a shorter period.")
        }
        let details = params["details"] as? Bool ?? false
        let sourceName = (params["source"] as? String)?.trimmingCharacters(in: .whitespaces)

        var result = range.description
        result["bucket"] = bucket.rawValue
        if bucket != .raw, bucket != .total {
            // So a week that has only just begun doesn't read as a sudden drop.
            let first = bucket.start(of: range.start, in: range), last = bucket.start(of: range.end.addingTimeInterval(-1), in: range)
            var partial: [String] = first < range.start ? [bucket.label(first)] : []
            if HealthRange.calendar.date(byAdding: bucket.components, to: last)! > range.end, partial.contains(bucket.label(last)) == false { partial.append(bucket.label(last)) }
            if partial.isEmpty == false { result["partial_buckets"] = partial }
        }
        let size = AnswerSize()
        // Thousands of samples per type add up in the extension's memory, so long reads go one or two at a time.
        result["results"] = try await each(types, atOnce: bucket == .raw && limit > 1000 ? 2 : 4) { type -> [String: Any] in
            var item: [String: Any] = ["type": type.name]
            var sources: Set<HKSource>?
            if let sourceName, sourceName.isEmpty == false {
                let all = try await self.sources(of: type)
                let matching = all.filter { $0.name.localizedCaseInsensitiveContains(sourceName) }
                guard matching.isEmpty == false else {
                    item["rows"] = [Any]()
                    item["note"] = all.isEmpty ? "No data." : "Nothing from “\(sourceName)”. Sources of \(type.name): \(Set(all.map(\.name)).sorted().joined(separator: ", "))."
                    return item
                }
                sources = Set(matching)
            }
            switch type.kind {
            case .quantity where bucket == .raw: try await rawQuantities(type, range, sources, limit, details, into: &item)
            case .quantity: try await bucketedQuantities(type, range, bucket, sources, limit, into: &item)
            case .category where bucket == .raw: try await rawCategories(type, range, sources, limit, details, into: &item)
            case .category: try await bucketedCategories(type, range, bucket, sources, limit, into: &item)
            case .record: try await HealthRecords.read(type, range, sources, limit, details, into: &item)
            }
            try size.add((item["rows"] as? [Any])?.count ?? 0)
            return item
        }
        return result
    }

    /// Stops a question whose answer the server would refuse for its length (300,000 characters: a row takes at least 22).
    private final class AnswerSize: @unchecked Sendable {
        private let lock = NSLock()
        private var rows = 0
        func add(_ count: Int) throws {
            guard lock.withLock({ rows += count; return rows <= 14_000 }) else {
                throw CommandError(code: "too_long", message: "That's more data than fits in one answer. Ask for a shorter period, fewer types, a larger bucket or a lower limit.")
            }
        }
    }

    private static func sources(of type: HealthType) async throws -> [HKSource] {
        guard let sampleType = type.sampleType else { return [] }
        return try await HealthAccess.read(or: []) {
            try await HKSourceQueryDescriptor(predicate: .sample(type: sampleType, predicate: nil)).result(for: HealthAccess.store)
        }
    }

    static func from(_ sources: Set<HKSource>?, _ predicate: NSPredicate) -> NSPredicate {
        guard let sources else { return predicate }
        return NSCompoundPredicate(andPredicateWithSubpredicates: [predicate, HKQuery.predicateForObjects(from: sources)])
    }

    private static func bucketedQuantities(_ type: HealthType, _ range: HealthRange, _ bucket: Bucket, _ sources: Set<HKSource>?, _ limit: Int, into item: inout [String: Any]) async throws {
        item["unit"] = type.label
        let overall = try await statistics(type, from(sources, range.predicate))
        if bucket != .total {
            // The newest buckets first, 2,000 at a time: a year of 15-minute buckets at once would take most of the memory
            // iOS gives the notification extension.
            var edges = [bucket.start(of: range.start, in: range)]
            var step = DateComponents()
            step.minute = bucket.components.minute.map { $0 * 2000 }
            step.hour = bucket.components.hour.map { $0 * 2000 }
            step.day = bucket.components.day.map { $0 * 2000 }
            step.month = bucket.components.month.map { $0 * 2000 }
            step.year = bucket.components.year.map { $0 * 2000 }
            while let last = edges.last, last < range.end { edges.append(HealthRange.calendar.date(byAdding: step, to: last)!) }

            var newest: [[Any]] = [], count = 0, sum = 0.0
            for (from, to) in zip(edges, edges.dropFirst()).reversed() {
                let part = HealthRange(start: max(from, range.start), end: min(to, range.end))
                for statistics in try await statistics(type, part, every: bucket.components, from: from, self.from(sources, part.overlapping)).reversed() {
                    count += 1
                    let total = total(statistics, type)
                    sum += total ?? 0
                    guard newest.count < limit else { continue }
                    let time = bucket.label(statistics.startDate)
                    newest.append(type.isCumulative ? [time, HealthFormat.number(total ?? 0)] : [
                        time, average(statistics, type).map(HealthFormat.number) ?? NSNull(),
                        statistics.minimumQuantity().map { HealthFormat.number(type.value($0)) } ?? NSNull(),
                        statistics.maximumQuantity().map { HealthFormat.number(type.value($0)) } ?? NSNull(),
                    ])
                }
            }
            item["columns"] = type.isCumulative ? ["time", "total"] : ["time", "avg", "min", "max"]
            item["rows"] = Array(newest.reversed())
            if count > limit { item["note"] = "The newest \(limit) of \(count) buckets. Raise limit or ask for a shorter period to see the rest." }
            if type.isCumulative, count > 0 { item["average_per_\(bucket.rawValue)_with_data"] = HealthFormat.number(sum / Double(count)) }
        }
        guard let overall else { return }
        var whole: [String: Any] = [:]
        whole.put("total", total(overall, type).map(HealthFormat.number))
        whole.put("avg", average(overall, type).map(HealthFormat.number))
        whole.put("min", overall.minimumQuantity().map { HealthFormat.number(type.value($0)) })
        whole.put("max", overall.maximumQuantity().map { HealthFormat.number(type.value($0)) })
        item["whole_period"] = whole
    }

    /// Adds rows with only the columns that say something: no end for instant readings, no source when there's just one.
    private static func table(_ rows: [(start: Date, end: Date, value: Any?, source: String)], into item: inout [String: Any]) {
        let lasting = rows.contains { $0.end.timeIntervalSince($0.start) >= 1 }
        let valued = rows.contains { $0.value != nil }
        let sources = Set(rows.map(\.source))
        item["columns"] = ["start"] + (lasting ? ["end"] : []) + (valued ? ["value"] : []) + (sources.count > 1 ? ["source"] : [])
        item["rows"] = rows.map { row -> [Any] in
            var cells: [Any] = [HealthFormat.second(row.start)]
            if lasting { cells.append(HealthFormat.second(row.end)) }
            if valued { cells.append(row.value ?? NSNull()) }
            if sources.count > 1 { cells.append(row.source) }
            return cells
        }
        if sources.count == 1 { item["source"] = sources.first }
    }

    /// Where to carry on when a raw read hit its limit: newest first, so the next page ends where this one stopped.
    static func page(_ samples: [HKSample], _ limit: Int, into item: inout [String: Any]) {
        guard samples.count >= limit, let last = samples.last else { return }
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = .current
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        item["more"] = true
        item["next_end"] = formatter.string(from: last.startDate)
    }

    private static func rawQuantities(_ type: HealthType, _ range: HealthRange, _ sources: Set<HKSource>?, _ limit: Int, _ details: Bool, into item: inout [String: Any]) async throws {
        item["unit"] = type.label
        guard let sampleType = type.sampleType else { return }
        let found = try await samples(sampleType, from(sources, range.predicate), limit: limit).compactMap { $0 as? HKQuantitySample }
        var rows: [(start: Date, end: Date, value: Any?, source: String)] = []
        for sample in found {
            // During a workout the watch stores one sample holding a whole series of readings.
            if sample.count > 1, rows.count < limit, let quantityType = type.quantityType {
                let series = try await HealthAccess.read(or: []) { () -> [(Date, Date, Double)] in
                    var readings: [(Date, Date, Double)] = []
                    let descriptor = HKQuantitySeriesSampleQueryDescriptor(predicate: .quantitySample(type: quantityType, predicate: HKQuery.predicateForObject(with: sample.uuid)))
                    for try await reading in descriptor.results(for: HealthAccess.store) {
                        readings.append((reading.dateInterval.start, reading.dateInterval.end, type.value(reading.quantity)))
                    }
                    return readings
                }
                if series.isEmpty == false {
                    rows += series.reversed().map { ($0.0, $0.1, HealthFormat.number($0.2), source(sample)) }
                    continue
                }
            }
            rows.append((sample.startDate, sample.endDate, HealthFormat.number(type.value(sample.quantity)), source(sample)))
        }
        table(Array(rows.prefix(limit)), into: &item)
        if rows.count > limit {
            // A series was cut: continue from the last reading shown.
            item["more"] = true
            item["next_end"] = Dates.iso(rows[limit - 1].start)
        } else {
            page(found, limit, into: &item)
        }
        if details { addDetails(found, into: &item) }
    }

    private static func addDetails(_ samples: [HKSample], into item: inout [String: Any]) {
        item["details"] = samples.prefix(200).compactMap { sample -> [String: Any]? in
            var entry: [String: Any] = [:]
            entry.put("metadata", HealthFormat.metadata(sample.metadata))
            entry.put("device", sample.device?.name ?? sample.sourceRevision.productType)
            guard entry.isEmpty == false else { return nil }
            entry["start"] = HealthFormat.second(sample.startDate)
            return entry
        }
    }

    private static func rawCategories(_ type: HealthType, _ range: HealthRange, _ sources: Set<HKSource>?, _ limit: Int, _ details: Bool, into item: inout [String: Any]) async throws {
        guard let sampleType = type.sampleType else { return }
        let found = try await samples(sampleType, from(sources, range.predicate), limit: limit).compactMap { $0 as? HKCategorySample }
        table(found.map { ($0.startDate, $0.endDate, type.values.isEmpty ? nil : type.values[$0.value] ?? "\($0.value)", source($0)) }, into: &item)
        page(found, limit, into: &item)
        if details { addDetails(found, into: &item) }
    }

    private static func bucketedCategories(_ type: HealthType, _ range: HealthRange, _ bucket: Bucket, _ sources: Set<HKSource>?, _ limit: Int, into item: inout [String: Any]) async throws {
        guard let sampleType = type.sampleType else { return }
        var buckets: [Date: (count: Int, seconds: Double, values: [String: Int])] = [:]
        try await forEach(sampleType, range, { from(sources, $0.predicate) }) { found in
            for case let sample as HKCategorySample in found {
                let start = bucket.start(of: sample.startDate, in: range)
                var entry = buckets[start] ?? (0, 0, [:])
                entry.count += 1
                entry.seconds += sample.endDate.timeIntervalSince(sample.startDate)
                if let value = type.values[sample.value] { entry.values[value, default: 0] += 1 }
                buckets[start] = entry
            }
            return true
        }
        let valued = type.values.isEmpty == false
        item["columns"] = ["time", "count", "minutes"] + (valued ? ["by_value"] : [])
        item["rows"] = buckets.sorted { $0.key < $1.key }.suffix(limit).map { start, entry -> [Any] in
            [bucket.label(start), entry.count, HealthFormat.minutes(entry.seconds)] + (valued ? [entry.values] : [])
        }
        if type.name == "sleep" { item["note"] = "Raw sleep segments, which overlap between sources. get_sleep gives nights with proper totals." }
    }

    // MARK: Day by day

    /// What a day's summary holds. Everything else is a query_health_data away.
    private static let daily = [
        "steps", "walking_running_distance", "cycling_distance", "swimming_distance", "flights_climbed", "active_energy", "resting_energy",
        "exercise_time", "stand_time", "time_in_daylight", "heart_rate", "resting_heart_rate", "walking_heart_rate", "hrv_sdnn", "respiratory_rate",
        "blood_oxygen", "sleeping_wrist_temperature", "vo2_max", "weight", "body_fat", "walking_speed", "environmental_audio_exposure",
        "headphone_audio_exposure", "blood_glucose", "body_temperature", "dietary_energy", "dietary_protein", "dietary_carbohydrates",
        "dietary_fat_total", "dietary_water", "dietary_caffeine", "alcoholic_drinks",
    ]
    /// Measured now and then, so worth showing even when the period has none.
    private static let occasional = ["weight", "body_fat", "vo2_max", "height", "resting_heart_rate", "hrv_sdnn", "blood_pressure_systolic", "blood_pressure_diastolic"]
    /// Shown with their lowest and highest.
    private static let ranged: Set<String> = ["heart_rate", "blood_oxygen", "blood_glucose"]

    private static func summary(_ params: [String: Any]) async throws -> [String: Any] {
        let range = try HealthRange(params, defaultDays: 1, maxDays: 31)
        // Whole days, whatever time the period starts.
        let whole = HealthRange(start: HealthRange.calendar.startOfDay(for: range.start), end: range.end)
        var days = Dictionary(uniqueKeysWithValues: whole.days.map { (HealthFormat.day($0), [String: Any]()) })
        var units: [String: String] = [:]

        let types = daily.map(HealthCatalog.named)
        let figures = try await each(types) { type in try await statistics(type, whole, every: DateComponents(day: 1), from: whole.start) }
        for (type, statistics) in zip(types, figures) where statistics.isEmpty == false {
            units[type.name] = type.label
            for entry in statistics {
                let day = HealthFormat.day(entry.startDate)
                guard days[day] != nil else { continue }
                if type.isCumulative {
                    days[day]!.put(type.name, total(entry, type).map(HealthFormat.number))
                } else if ranged.contains(type.name) {
                    var value: [String: Any] = [:]
                    value.put("avg", average(entry, type).map(HealthFormat.number))
                    value.put("min", entry.minimumQuantity().map { HealthFormat.number(type.value($0)) })
                    value.put("max", entry.maximumQuantity().map { HealthFormat.number(type.value($0)) })
                    days[day]![type.name] = value
                } else {
                    days[day]!.put(type.name, average(entry, type).map(HealthFormat.number))
                }
            }
        }
        for ring in try await rings(whole) {
            guard let day = ring["date"] as? String, days[day] != nil else { continue }
            days[day]!["rings"] = ring.filter { $0.key != "date" }
        }
        for night in try await HealthSleep.nights(whole) { days[night.day]?["sleep"] = night.brief }
        for workout in try await samples(.workoutType(), whole.predicate, limit: 200, oldestFirst: true).compactMap({ $0 as? HKWorkout }) {
            let day = HealthFormat.day(workout.startDate)
            guard days[day] != nil else { continue }
            days[day]!["workouts"] = (days[day]!["workouts"] as? [[String: Any]] ?? []) + [HealthWorkouts.brief(workout)]
        }
        let mindful = HealthCatalog.named("mindful_session")
        var calm: [String: Double] = [:]
        for sample in try await samples(mindful.sampleType!, whole.predicate, limit: 1000) {
            calm[HealthFormat.day(sample.startDate), default: 0] += sample.endDate.timeIntervalSince(sample.startDate)
        }
        for (day, seconds) in calm { days[day]?["mindful_minutes"] = HealthFormat.minutes(seconds) }

        var latest: [String: Any] = [:]
        for name in occasional where units[name] == nil {
            let type = HealthCatalog.named(name)
            guard let sample = try await samples(type.sampleType!, nil, limit: 1).first as? HKQuantitySample else { continue }
            latest[name] = ["value": HealthFormat.number(type.value(sample.quantity)), "unit": type.label, "date": HealthFormat.day(sample.startDate)]
        }
        let today = HealthFormat.day(Date())
        return [
            "time_zone": TimeZone.current.identifier,
            "as_of": Dates.iso(Date()),
            "days": days.sorted { $0.key > $1.key }.map { day, values -> [String: Any] in
                var values = values
                values["date"] = day
                if day == today { values["so_far"] = true }
                return values
            },
            "units": units,
            "latest": latest,
            "note": "Missing fields mean nothing was recorded or shared. Sleep belongs to the day it ended.",
        ]
    }

    /// Move, exercise and stand rings per day, oldest first.
    static func rings(_ range: HealthRange) async throws -> [[String: Any]] {
        let calendar = HealthRange.calendar
        func components(_ date: Date) -> DateComponents {
            var components = calendar.dateComponents([.era, .year, .month, .day], from: date)
            components.calendar = calendar
            return components
        }
        let predicate = HKQuery.predicate(forActivitySummariesBetweenStart: components(range.start), end: components(range.end.addingTimeInterval(-1)))
        let summaries = try await HealthAccess.read(or: []) { try await HKActivitySummaryQueryDescriptor(predicate: predicate).result(for: HealthAccess.store) }
        return summaries.compactMap { summary -> [String: Any]? in
            guard let date = calendar.date(from: summary.dateComponents(for: calendar)) else { return nil }
            var item: [String: Any] = ["date": HealthFormat.day(date)]
            func ring(_ name: String, _ value: HKQuantity, _ goal: HKQuantity?, _ unit: HKUnit) {
                let value = value.doubleValue(for: unit), goal = goal?.doubleValue(for: unit) ?? 0
                item[name] = HealthFormat.number(value)
                guard goal > 0 else { return }
                item["\(name)_goal"] = HealthFormat.number(goal)
                item["\(name)_closed"] = value >= goal
            }
            if summary.activityMoveMode == .appleMoveTime {
                ring("move_minutes", summary.appleMoveTime, summary.appleMoveTimeGoal, .minute())
            } else {
                ring("move_kcal", summary.activeEnergyBurned, summary.activeEnergyBurnedGoal, .kilocalorie())
            }
            ring("exercise_minutes", summary.appleExerciseTime, summary.exerciseTimeGoal, .minute())
            ring("stand_hours", summary.appleStandHours, summary.standHoursGoal, .count())
            if summary.isPaused { item["paused"] = true }
            return item
        }.sorted { ($0["date"] as! String) < ($1["date"] as! String) }
    }

    // MARK: About the owner

    static func medications() async throws -> [HKUserAnnotatedMedication] {
        try await HealthAccess.read(or: []) { try await HKUserAnnotatedMedicationQueryDescriptor().result(for: HealthAccess.store) }
    }

    private static func profile() async throws -> [String: Any] {
        let store = HealthAccess.store
        var result: [String: Any] = [:]
        /// An empty field in the Health profile can come back as an error without a reason.
        func characteristic<T>(_ read: () throws -> T) async throws -> T? {
            try await HealthAccess.read(or: nil) {
                do { return try read() } catch let error as HKError { throw error } catch { return nil }
            }
        }

        if let birth = try await characteristic({ try store.dateOfBirthComponents() }), let year = birth.year, let month = birth.month, let day = birth.day {
            result["date_of_birth"] = String(format: "%04d-%02d-%02d", year, month, day)
            if let date = HealthRange.calendar.date(from: DateComponents(year: year, month: month, day: day)) {
                result.put("age", HealthRange.calendar.dateComponents([.year], from: date, to: Date()).year)
            }
        }
        let sexes: [HKBiologicalSex: String] = [.female: "female", .male: "male", .other: "other"]
        result.put("biological_sex", try await characteristic { try store.biologicalSex() }.flatMap { sexes[$0.biologicalSex] })
        let blood: [HKBloodType: String] = [.aPositive: "A+", .aNegative: "A-", .bPositive: "B+", .bNegative: "B-", .abPositive: "AB+", .abNegative: "AB-", .oPositive: "O+", .oNegative: "O-"]
        result.put("blood_type", try await characteristic { try store.bloodType() }.flatMap { blood[$0.bloodType] })
        if let skin = try await characteristic({ try store.fitzpatrickSkinType() })?.skinType, skin != .notSet { result["skin_type"] = "Fitzpatrick \(skin.rawValue)" }
        if let wheelchair = try await characteristic({ try store.wheelchairUse() })?.wheelchairUse, wheelchair != .notSet { result["wheelchair"] = wheelchair == .yes }

        var measurements: [String: Any] = [:]
        for name in ["height", "weight", "bmi", "body_fat", "lean_body_mass", "waist_circumference", "resting_heart_rate", "vo2_max", "cycling_functional_threshold_power"] {
            let type = HealthCatalog.named(name)
            guard let sample = try await samples(type.sampleType!, nil, limit: 1).first as? HKQuantitySample else { continue }
            measurements[name] = ["value": HealthFormat.number(type.value(sample.quantity)), "unit": type.label, "date": HealthFormat.day(sample.startDate)]
        }
        if measurements.isEmpty == false { result["measurements"] = measurements }

        if let today = try await rings(HealthRange(start: Date().addingTimeInterval(-7 * 86_400), end: Date())).last {
            result["activity_goals"] = today.filter { $0.key.hasSuffix("_goal") }
        }
        if #available(iOS 27.0, *) {
            for name in ["heart_rate", "cycling_power"] {
                let type = HealthCatalog.named(name)
                let zones = try await HealthAccess.read(or: nil) { try await store.preferredWorkoutZoneConfiguration(for: type.quantityType!) }
                // Without a threshold power, iOS returns zones that all end at zero.
                guard let zones, zones.zones.contains(where: { ($0.maximum.map(type.value) ?? 0) > 0 }) else { continue }
                result["\(name)_zones"] = HealthWorkouts.describe(zones, type)
            }
        }
        let medications = try await medications()
        if medications.isEmpty == false { result["medications"] = medications.map(HealthRecords.describe) }
        if result.isEmpty { result["note"] = "Nothing here: the owner hasn't filled in their Health profile, or didn't share it." }
        result["time_zone"] = TimeZone.current.identifier
        return result
    }
}
