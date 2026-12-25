import CoreLocation
import Foundation
import HealthKit

/// Workouts: a list with the figures that matter, and one in full (splits, zones, laps, route).
enum HealthWorkouts {
    private static let distances = ["walking_running_distance", "cycling_distance", "swimming_distance", "wheelchair_distance", "rowing_distance", "paddle_sports_distance", "skating_distance", "cross_country_skiing_distance", "snow_sports_distance"].map(HealthCatalog.named)
    private static let heartRate = HealthCatalog.named("heart_rate")
    private static let onFoot: Set<HKWorkoutActivityType> = [.running, .walking, .hiking, .trackAndField, .wheelchairRunPace, .wheelchairWalkPace]

    // MARK: List

    static func list(_ params: [String: Any]) async throws -> [String: Any] {
        let range = try HealthRange(params, defaultDays: 30)
        let limit = min(max(JSONNumber.int(params["limit"]) ?? 20, 1), 200)
        var wanted: NSPredicate?
        if let activity = params["activity"] as? String, activity.isEmpty == false {
            wanted = NSCompoundPredicate(orPredicateWithSubpredicates: try HealthCatalog.activities(matching: activity).map(HKQuery.predicateForWorkouts(with:)))
        }
        let filter = wanted
        var rows: [[String: Any]] = [], count = 0
        var totals: [String: (count: Int, seconds: Double, meters: Double, energy: Double)] = [:]
        try await HealthReader.forEach(.workoutType(), range, { NSCompoundPredicate(andPredicateWithSubpredicates: [$0.predicate] + (filter.map { [$0] } ?? [])) }, page: 100) { page in
            let found = page.compactMap { $0 as? HKWorkout }
            for workout in found {
                let name = HealthCatalog.name(of: workout.workoutActivityType)
                var total = totals[name] ?? (0, 0, 0, 0)
                total.count += 1
                total.seconds += workout.duration
                total.meters += distance(workout) ?? 0
                total.energy += energy(workout) ?? 0
                totals[name] = total
            }
            let shown = Array(found.prefix(max(limit - rows.count, 0)))
            if let newest = shown.first, let oldest = shown.last {
                let effort = try await efforts(from: oldest.startDate, to: newest.endDate)
                rows += try await HealthReader.each(shown) { try await row($0, effort: effort) }
            }
            count += found.count
            return true
        }
        var result = range.description
        result["count"] = count
        result["workouts"] = rows
        if count > rows.count { result["note"] = "The newest \(rows.count) of \(count). Raise limit, or ask for an earlier end, to see more; totals cover all of them." }
        result["totals"] = totals.sorted { $0.value.seconds > $1.value.seconds }.map { name, total -> [String: Any] in
            var item: [String: Any] = ["activity": name, "count": total.count, "minutes": HealthFormat.minutes(total.seconds)]
            if total.meters > 0 { item["distance_km"] = HealthFormat.number(total.meters / 1000) }
            if total.energy > 0 { item["active_energy_kcal"] = HealthFormat.number(total.energy) }
            return item
        }
        return result
    }

    static func distance(_ workout: HKWorkout) -> Double? {
        // Multisport workouts have several.
        let sums = distances.compactMap { type in workout.statistics(for: type.quantityType!)?.sumQuantity()?.doubleValue(for: .meter()) }
        return sums.isEmpty ? workout.totalDistance?.doubleValue(for: .meter()) : sums.reduce(0, +)
    }

    static func energy(_ workout: HKWorkout) -> Double? {
        workout.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity()?.doubleValue(for: .kilocalorie())
    }

    /// One line for a day's summary.
    static func brief(_ workout: HKWorkout) -> [String: Any] {
        var item: [String: Any] = [
            "id": workout.uuid.uuidString, "activity": HealthCatalog.name(of: workout.workoutActivityType),
            "start": HealthFormat.clock(workout.startDate), "minutes": HealthFormat.minutes(workout.duration),
        ]
        if let meters = distance(workout), meters > 0 { item["distance_km"] = HealthFormat.number(meters / 1000) }
        item.put("active_energy_kcal", energy(workout).map(HealthFormat.number))
        return item
    }

    private static func row(_ workout: HKWorkout, effort: [HKQuantitySample]) async throws -> [String: Any] {
        var item = brief(workout)
        item["start"] = HealthFormat.minute(workout.startDate)
        item["end"] = HealthFormat.minute(workout.endDate)
        for (key, value) in speed(workout.workoutActivityType, meters: distance(workout) ?? 0, seconds: workout.duration) { item[key] = value }
        var heart = workout.statistics(for: heartRate.quantityType!)
        // Other apps don't always attach the heart rate to the workout; the watch still recorded it.
        if heart?.averageQuantity() == nil { heart = try await HealthReader.statistics(heartRate, HKQuery.predicateForSamples(withStart: workout.startDate, end: workout.endDate, options: .strictStartDate)) }
        item.put("avg_heart_rate", HealthReader.average(heart, heartRate).map(HealthFormat.number))
        item.put("max_heart_rate", heart?.maximumQuantity().map { HealthFormat.number(heartRate.value($0)) })
        let metadata = workout.metadata ?? [:]
        item.put("indoor", metadata[HKMetadataKeyIndoorWorkout] as? Bool)
        item.put("elevation_gain_m", (metadata[HKMetadataKeyElevationAscended] as? HKQuantity).map { HealthFormat.number($0.doubleValue(for: .meter())) })
        item.put("name", metadata[HKMetadataKeyWorkoutBrandName] as? String)
        for sample in effort where sample.startDate >= workout.startDate.addingTimeInterval(-1) && sample.startDate <= workout.endDate.addingTimeInterval(1) {
            let key = sample.quantityType == HKQuantityType(.workoutEffortScore) ? "effort" : "estimated_effort"
            item[key] = HealthFormat.number(sample.quantity.doubleValue(for: .appleEffortScore()))
        }
        item["source"] = HealthReader.source(workout)
        return item
    }

    private static func efforts(from start: Date, to end: Date) async throws -> [HKQuantitySample] {
        let period = HKQuery.predicateForSamples(withStart: start.addingTimeInterval(-1), end: end.addingTimeInterval(1), options: [])
        var found: [HKSample] = []
        for type in [HKQuantityType(.estimatedWorkoutEffortScore), HKQuantityType(.workoutEffortScore)] { found += try await HealthReader.samples(type, period, limit: 1000) }
        return found.compactMap { $0 as? HKQuantitySample }
    }

    /// Pace on foot and in the water, speed for everything else.
    private static func speed(_ activity: HKWorkoutActivityType, meters: Double, seconds: Double) -> [String: Any] {
        guard meters > 10, seconds > 0 else { return [:] }
        if onFoot.contains(activity) { return ["pace_per_km": HealthFormat.pace(seconds / meters * 1000), "pace_per_mile": HealthFormat.pace(seconds / meters * 1609.344)] }
        if activity == .swimming { return ["pace_per_100m": HealthFormat.pace(seconds / meters * 100)] }
        return ["avg_speed_kmh": HealthFormat.number(meters / seconds * 3.6)]
    }

    // MARK: One workout in full

    static func detail(_ params: [String: Any]) async throws -> [String: Any] {
        let workout = try await find(params)
        let elapsed = max(workout.endDate.timeIntervalSince(workout.startDate), 1)
        let period = HKQuery.predicateForSamples(withStart: workout.startDate, end: workout.endDate, options: .strictStartDate)
        var result = try await row(workout, effort: efforts(from: workout.startDate, to: workout.endDate))
        result["time_zone"] = TimeZone.current.identifier
        result["start"] = HealthFormat.second(workout.startDate)
        result["end"] = HealthFormat.second(workout.endDate)
        result["elapsed_minutes"] = HealthFormat.minutes(elapsed)
        result.put("recorded_on", workout.device?.name ?? workout.sourceRevision.productType)
        // The rest of the metadata: these have fields of their own.
        let shown: Set<String> = [HKMetadataKeyIndoorWorkout, HKMetadataKeyElevationAscended, HKMetadataKeyWeatherCondition, HKMetadataKeyWorkoutBrandName, HKMetadataKeyTimeZone]
        result.put("metadata", HealthFormat.metadata(workout.metadata?.filter { shown.contains($0.key) == false }))
        if let raw = workout.metadata?[HKMetadataKeyWeatherCondition] as? Int, let weather = weather(raw) { result["weather"] = weather }

        // Every figure recorded with the workout: energy, power, cadence, stride, ground contact…
        result["statistics"] = figures(workout.allStatistics)

        let pauses = pauses(workout)
        let events = workout.workoutEvents ?? []
        let laps = events.filter { $0.type == .lap }
        if laps.isEmpty == false {
            result["laps"] = laps.prefix(200).enumerated().map { index, lap -> [String: Any] in
                var item: [String: Any] = ["lap": index + 1, "at_seconds": Int(lap.dateInterval.start.timeIntervalSince(workout.startDate)), "seconds": HealthFormat.number(lap.dateInterval.duration)]
                item.put("metadata", HealthFormat.metadata(lap.metadata))
                return item
            }
        }
        if pauses.isEmpty == false { result["pauses"] = ["count": pauses.count, "minutes": HealthFormat.minutes(pauses.reduce(0) { $0 + $1.duration })] }
        if workout.workoutActivities.count > 1 {
            result["parts"] = workout.workoutActivities.prefix(100).map { part -> [String: Any] in
                ["activity": HealthCatalog.name(of: part.workoutConfiguration.activityType), "at_seconds": Int(part.startDate.timeIntervalSince(workout.startDate)),
                 "minutes": HealthFormat.minutes(part.duration), "statistics": figures(part.allStatistics)]
            }
        }
        if #available(iOS 27.0, *), let groups = workout.zoneGroupsByType {
            for (quantityType, group) in groups {
                guard let type = HealthCatalog.type(for: quantityType) else { continue }
                result["\(type.name)_zones"] = describe(group.configuration, type, times: Dictionary(group.zoneDurations.map { ($0.zone.index, $0.duration) }, uniquingKeysWith: +))
            }
        }

        // Series: what the watch recorded, in even steps. Falls back to everything measured in that time.
        func series(_ type: HealthType, step: Int) async throws -> [HKStatistics] {
            let range = HealthRange(start: workout.startDate, end: workout.endDate)
            let own = try await HealthReader.statistics(type, range, every: DateComponents(second: step), from: workout.startDate, HKQuery.predicateForObjects(from: workout))
            return own.isEmpty ? try await HealthReader.statistics(type, range, every: DateComponents(second: step), from: workout.startDate, period) : own
        }

        let unit = params["splits"] as? String ?? "km"
        if unit != "none", let type = distances.first(where: { (workout.statistics(for: $0.quantityType!)?.sumQuantity()?.doubleValue(for: .meter()) ?? 0) > 0 }) {
            guard ["km", "mile"].contains(unit) else { throw CommandError.invalid("splits must be km, mile or none.") }
            let step = max(5, Int((elapsed / 1500).rounded(.up)))
            let distance = try await series(type, step: step), heart = try await series(heartRate, step: step)
            let splits = splits(distance, heart, pauses, every: unit == "km" ? 1000 : 1609.344, activity: workout.workoutActivityType)
            if splits.isEmpty == false {
                result["splits"] = splits
                result["split_unit"] = unit
            }
        }

        let points = min(max(JSONNumber.int(params["series_points"]) ?? 60, 1), 1000)
        let names = params["series"] as? [String] ?? ["heart_rate"]
        guard names.count <= 10 else { throw CommandError.invalid("At most 10 series at a time.") }
        var columns: [String: Any] = [:]
        let step = max(1, Int((elapsed / Double(points)).rounded(.up)))
        for type in try names.map(HealthCatalog.find) {
            guard type.kind == .quantity else { throw CommandError.invalid("“\(type.name)” isn't measured over time. Series take types like heart_rate, running_power, cycling_cadence.") }
            let rows = try await series(type, step: step).map { entry -> [Any] in
                [Int(entry.startDate.timeIntervalSince(workout.startDate).rounded()), HealthFormat.number(HealthReader.total(entry, type) ?? HealthReader.average(entry, type) ?? .nan)]
            }
            if rows.isEmpty == false { columns[type.name] = ["unit": type.label, "columns": ["at_seconds", type.isCumulative ? "total" : "avg"], "rows": rows] as [String: Any] }
        }
        if columns.isEmpty == false {
            result["series"] = columns
            result["series_step_seconds"] = step
        }

        let after = HKQuery.predicateForSamples(withStart: workout.endDate.addingTimeInterval(-60), end: workout.endDate.addingTimeInterval(15 * 60), options: .strictStartDate)
        let recovery = HealthCatalog.named("heart_rate_recovery")
        if let sample = try await HealthReader.samples(recovery.sampleType!, after, limit: 1).first as? HKQuantitySample {
            result["heart_rate_recovery_1min"] = HealthFormat.number(recovery.value(sample.quantity))
        }

        let routes = try await HealthReader.samples(HKSeriesType.workoutRoute(), HKQuery.predicateForObjects(from: workout), limit: 20, oldestFirst: true).compactMap { $0 as? HKWorkoutRoute }
        result["has_route"] = routes.isEmpty == false
        if routes.isEmpty == false, params["route"] as? Bool == true {
            result["route"] = try await route(routes, from: workout.startDate, points: min(max(JSONNumber.int(params["route_points"]) ?? 200, 2), 5000))
        }
        return result
    }

    private static func find(_ params: [String: Any]) async throws -> HKWorkout {
        if let id = params["id"] as? String, id.isEmpty == false {
            guard let uuid = UUID(uuidString: id) else { throw CommandError.invalid("“\(id.prefix(60))” isn't a workout id. get_workouts lists them.") }
            guard let workout = try await HealthReader.samples(.workoutType(), HKQuery.predicateForObject(with: uuid), limit: 1).first as? HKWorkout else {
                throw CommandError.notFound("There's no workout with that id. get_workouts lists them.")
            }
            return workout
        }
        var predicate: NSPredicate?
        if let activity = params["activity"] as? String, activity.isEmpty == false {
            predicate = NSCompoundPredicate(orPredicateWithSubpredicates: try HealthCatalog.activities(matching: activity).map(HKQuery.predicateForWorkouts(with:)))
        }
        guard let workout = try await HealthReader.samples(.workoutType(), predicate, limit: 1).first as? HKWorkout else {
            throw CommandError.notFound("There are no workouts\(params["activity"].map { " of the kind “\($0)”" } ?? ""), or they aren't shared with Agent Utilities.")
        }
        return workout
    }

    private static func figures(_ statistics: [HKQuantityType: HKStatistics]) -> [String: Any] {
        var result: [String: Any] = [:]
        for (quantityType, statistics) in statistics {
            guard let type = HealthCatalog.type(for: quantityType) else { continue }
            var item: [String: Any] = ["unit": type.label]
            item.put("total", HealthReader.total(statistics, type).map(HealthFormat.number))
            item.put("avg", HealthReader.average(statistics, type).map(HealthFormat.number))
            item.put("min", statistics.minimumQuantity().map { HealthFormat.number(type.value($0)) })
            item.put("max", statistics.maximumQuantity().map { HealthFormat.number(type.value($0)) })
            if item.count > 1 { result[type.name] = item }
        }
        return result
    }

    private static func pauses(_ workout: HKWorkout) -> [DateInterval] {
        var pauses: [DateInterval] = [], since: Date?
        for event in (workout.workoutEvents ?? []).sorted(by: { $0.dateInterval.start < $1.dateInterval.start }) {
            if event.type == .pause, since == nil { since = event.dateInterval.start }
            if event.type == .resume, let start = since {
                pauses.append(DateInterval(start: start, end: max(event.dateInterval.start, start)))
                since = nil
            }
        }
        if let since, since < workout.endDate { pauses.append(DateInterval(start: since, end: workout.endDate)) }
        return pauses
    }

    /// Time, pace and heart rate for each kilometre or mile, leaving pauses out.
    private static func splits(_ distance: [HKStatistics], _ heart: [HKStatistics], _ pauses: [DateInterval], every length: Double, activity: HKWorkoutActivityType) -> [[String: Any]] {
        func active(_ start: Date, _ end: Date) -> Double {
            guard end > start else { return 0 }
            let interval = DateInterval(start: start, end: end)
            return max(interval.duration - pauses.reduce(0) { $0 + ($1.intersection(with: interval)?.duration ?? 0) }, 0)
        }
        let beats = heart.compactMap { entry in entry.averageQuantity().map { (entry.startDate, heartRate.value($0)) } }
        var splits: [[String: Any]] = [], covered = 0.0, began = distance.first?.startDate ?? .distantPast
        func close(at end: Date, meters: Double) {
            let seconds = active(began, end)
            var item: [String: Any] = ["split": splits.count + 1, "seconds": Int(seconds.rounded())]
            if meters < length - 1 { item["distance_m"] = Int(meters.rounded()) }
            for (key, value) in speed(activity, meters: meters, seconds: seconds) where key != (length > 1500 ? "pace_per_km" : "pace_per_mile") { item[key] = value }
            let rates = beats.filter { $0.0 >= began && $0.0 < end }.map(\.1)
            if rates.isEmpty == false { item["avg_heart_rate"] = Int((rates.reduce(0, +) / Double(rates.count)).rounded()) }
            splits.append(item)
            began = end
        }
        for entry in distance {
            guard var meters = entry.sumQuantity()?.doubleValue(for: .meter()), meters > 0, splits.count < 500 else { continue }
            var from = entry.startDate
            // A step can reach the mark partway through, or (a coarse one) pass several.
            while covered + meters >= length {
                let part = length - covered
                let at = from.addingTimeInterval(entry.endDate.timeIntervalSince(from) * part / meters)
                close(at: at, meters: length)
                meters -= part
                covered = 0
                from = at
            }
            covered += meters
        }
        if covered >= length * 0.05, let last = distance.last { close(at: last.endDate, meters: covered) }
        return splits
    }

    /// The path, thinned to the number of points asked for while it's read: hours of GPS don't fit in the extension's memory.
    private static func route(_ routes: [HKWorkoutRoute], from start: Date, points: Int) async throws -> [String: Any] {
        let total = routes.reduce(0) { $0 + $1.count }
        let stride = max(1, Int((Double(total) / Double(points)).rounded(.up)))
        var rows: [[Any]] = [], index = 0, last: CLLocation?
        func add(_ location: CLLocation) {
            rows.append([Int(location.timestamp.timeIntervalSince(start).rounded()), (location.coordinate.latitude * 1e5).rounded() / 1e5, (location.coordinate.longitude * 1e5).rounded() / 1e5,
                         location.verticalAccuracy >= 0 ? HealthFormat.number(location.altitude) : NSNull(), location.speed >= 0 ? HealthFormat.number(location.speed * 3.6) : NSNull()])
        }
        for route in routes {
            try await HealthAccess.read(or: ()) {
                for try await location in HKWorkoutRouteQueryDescriptor(route).results(for: HealthAccess.store) {
                    if index % stride == 0 { add(location) }
                    index += 1
                    last = location
                }
            }
        }
        if let last, (index - 1) % stride != 0 { add(last) }
        return ["columns": ["at_seconds", "latitude", "longitude", "altitude_m", "speed_kmh"], "rows": rows, "recorded_points": total]
    }

    // MARK: Zones and weather

    @available(iOS 27.0, *)
    static func describe(_ zones: HKWorkoutZoneConfiguration, _ type: HealthType, times: [Int: TimeInterval]? = nil) -> [String: Any] {
        let first = zones.zones.map(\.index).min() ?? 0
        return [
            "unit": type.label,
            "set_by": zones.source == .user ? "user" : zones.source == .app ? "app" : "automatic",
            "zones": zones.zones.sorted { $0.index < $1.index }.map { zone -> [String: Any] in
                var item: [String: Any] = ["zone": zone.index - first + 1]
                item.put("from", zone.minimum.map { HealthFormat.number(type.value($0)) })
                item.put("to", zone.maximum.map { HealthFormat.number(type.value($0)) })
                if let times { item["minutes"] = HealthFormat.minutes(times[zone.index] ?? 0) }
                return item
            },
        ]
    }

    private static func weather(_ raw: Int) -> String? {
        let names = ["clear", "fair", "partly cloudy", "mostly cloudy", "cloudy", "foggy", "haze", "windy", "blustery", "smoky", "dust", "snow", "hail", "sleet", "freezing drizzle", "freezing rain", "mixed rain and hail", "mixed rain and snow", "mixed rain and sleet", "mixed snow and sleet", "drizzle", "scattered showers", "showers", "thunderstorms", "tropical storm", "hurricane", "tornado"]
        return names.indices.contains(raw - 1) ? names[raw - 1] : nil
    }
}
