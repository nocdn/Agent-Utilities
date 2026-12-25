import Foundation
import HealthKit

/// Sleep as nights rather than segments. Several devices and apps can record the same night, so each day uses the one
/// source that knows most about it instead of adding them together.
enum HealthSleep {
    /// One stretch of sleep: a night, or a nap.
    struct Session {
        var start: Date
        var end: Date
        /// Seconds per stage ("deep", "rem", "core", "awake", and "asleep" when the stage isn't known).
        var stages: [String: TimeInterval]
        var segments: [(stage: String, start: Date, end: Date)]
        var asleep: TimeInterval
        /// First and last moment asleep.
        var fellAsleep: Date
        var wokeUp: Date
        var awakenings: Int
    }

    struct Night {
        var day: String
        var source: String
        var sessions: [Session]
        /// The longest: the night itself. The others are naps, or the rest of a broken night.
        var main: Session { sessions.max { $0.asleep < $1.asleep }! }
        var asleep: TimeInterval { sessions.reduce(0) { $0 + $1.asleep } }

        func stage(_ name: String) -> TimeInterval? {
            let found = sessions.compactMap { $0.stages[name] }
            return found.isEmpty ? nil : found.reduce(0, +)
        }

        var brief: [String: Any] {
            var item: [String: Any] = ["asleep_hours": HealthFormat.number(asleep / 3600), "fell_asleep": HealthFormat.clock(main.fellAsleep), "woke_up": HealthFormat.clock(main.wokeUp)]
            for name in ["deep", "rem", "core", "awake"] { item.put("\(name)_minutes", stage(name).map { Int(($0 / 60).rounded()) }) }
            return item
        }
    }

    private static let asleepStages: Set<String> = ["asleep", "core", "deep", "rem"]

    private typealias Segment = (stage: String, start: Date, end: Date)

    static func nights(_ range: HealthRange) async throws -> [Night] {
        let type = HealthCatalog.named("sleep")
        // Sleep belongs to the day it ended. The first day's night may have begun the evening before, and one that began on
        // the last evening is read to its end, to see that it belongs to the day after.
        let from = range.start.addingTimeInterval(-18 * 3600), to = min(range.end.addingTimeInterval(18 * 3600), Date())
        let days = Set(range.days.map(HealthFormat.day))
        var bySource: [String: (name: String, segments: [Segment])] = [:]
        try await HealthReader.forEach(type.sampleType!, HealthRange(start: from, end: max(to, range.end)), \.overlapping) { found in
            for case let sample as HKCategorySample in found where sample.endDate > sample.startDate {
                guard let stage = HealthCatalog.sleepStages[sample.value] else { continue }
                bySource[sample.sourceRevision.source.bundleIdentifier, default: (HealthReader.source(sample), [])].segments.append((stage, sample.startDate, sample.endDate))
            }
            return true
        }
        var best: [String: Night] = [:]
        for (_, entry) in bySource {
            var nights: [String: Night] = [:]
            for session in sessions(entry.segments) {
                let day = HealthFormat.day(session.end)
                guard days.contains(day) else { continue }
                nights[day, default: Night(day: day, source: entry.name, sessions: [])].sessions.append(session)
            }
            for (day, night) in nights {
                guard let other = best[day] else { best[day] = night; continue }
                let staged = night.stage("deep") != nil || night.stage("rem") != nil, otherStaged = other.stage("deep") != nil || other.stage("rem") != nil
                if staged != otherStaged ? staged : night.asleep > other.asleep { best[day] = night }
            }
        }
        return best.values.sorted { $0.day < $1.day }
    }

    /// Splits one source's segments wherever more than 90 minutes went unrecorded.
    private static func sessions(_ segments: [Segment]) -> [Session] {
        var groups: [[Segment]] = [], until = Date.distantPast
        for segment in segments.sorted(by: { $0.start < $1.start }) {
            if groups.isEmpty || segment.start.timeIntervalSince(until) > 90 * 60 {
                groups.append([segment])
                until = segment.end
            } else {
                groups[groups.count - 1].append(segment)
                until = max(until, segment.end)
            }
        }
        return groups.compactMap { group in
            let staged = group.contains { ["core", "deep", "rem"].contains($0.stage) }
            // An app that writes both "asleep" and the stages inside it means the same sleep twice.
            let asleep = union(group.filter { asleepStages.contains($0.stage) }.map { ($0.start, $0.end) })
            guard let first = asleep.first, let last = asleep.last else { return nil }
            var stages: [String: TimeInterval] = [:]
            for stage in Set(group.map(\.stage)) where stage != "in_bed" && (stage != "asleep" || staged == false) {
                stages[stage] = length(union(group.filter { $0.stage == stage }.map { ($0.start, $0.end) }))
            }
            return Session(
                start: group[0].start, end: group.map(\.end).max()!, stages: stages, segments: group, asleep: length(asleep), fellAsleep: first.0, wokeUp: last.1,
                awakenings: group.filter { $0.stage == "awake" && $0.start > first.0 && $0.end < last.1 }.count
            )
        }
    }

    private static func union(_ intervals: [(Date, Date)]) -> [(Date, Date)] {
        var merged: [(Date, Date)] = []
        for interval in intervals.sorted(by: { $0.0 < $1.0 }) {
            if let last = merged.last, interval.0 <= last.1 { merged[merged.count - 1].1 = max(last.1, interval.1) } else { merged.append(interval) }
        }
        return merged
    }

    private static func length(_ intervals: [(Date, Date)]) -> TimeInterval { intervals.reduce(0) { $0 + $1.1.timeIntervalSince($1.0) } }

    // MARK: get_sleep

    static func list(_ params: [String: Any]) async throws -> [String: Any] {
        let range = try HealthRange(params, defaultDays: 7, maxDays: 92)
        let whole = HealthRange(start: HealthRange.calendar.startOfDay(for: range.start), end: range.end)
        let nights = try await nights(whole)
        let vitals = params["vitals"] as? Bool ?? (nights.count <= 14), segments = params["stages"] as? Bool ?? false
        let described = try await HealthReader.each(nights, atOnce: 4) { try await describe($0, vitals: vitals, segments: segments) }
        var result = whole.description
        result["nights"] = Array(described.reversed())
        result["note"] = nights.isEmpty
            ? "No sleep recorded in this period, or it isn't shared."
            : "Each night belongs to the day it ended. in_bed_minutes and stages depend on what recorded it: an Apple Watch gives stages, an iPhone alone only time in bed."
        guard nights.isEmpty == false else { return result }

        let count = Double(nights.count)
        var averages: [String: Any] = ["nights": nights.count, "asleep_hours": HealthFormat.number(nights.reduce(0) { $0 + $1.asleep } / count / 3600)]
        for name in ["deep", "rem", "core", "awake"] {
            let found = nights.compactMap { $0.stage(name) }
            if found.isEmpty == false { averages["\(name)_minutes"] = Int((found.reduce(0, +) / Double(found.count) / 60).rounded()) }
        }
        averages["fell_asleep"] = clock(nights.map(\.main.fellAsleep))
        averages["woke_up"] = clock(nights.map(\.main.wokeUp))
        result["averages"] = averages
        return result
    }

    /// The average time of day, on a circle: 23:50 and 00:10 average to midnight, not noon.
    private static func clock(_ dates: [Date]) -> String {
        let angles = dates.map { date -> Double in
            let time = HealthRange.calendar.dateComponents([.hour, .minute], from: date)
            return Double(time.hour! * 60 + time.minute!) / 1440 * 2 * .pi
        }
        let angle = atan2(angles.map { sin($0) }.reduce(0, +), angles.map { cos($0) }.reduce(0, +))
        let minutes = (Int((angle / (2 * .pi) * 1440).rounded()) + 1440) % 1440
        return String(format: "%02d:%02d", minutes / 60, minutes % 60)
    }

    private static func describe(_ night: Night, vitals: Bool, segments: Bool) async throws -> [String: Any] {
        let main = night.main
        var item = night.brief
        item["date"] = night.day
        item["source"] = night.source
        item["fell_asleep"] = HealthFormat.minute(main.fellAsleep)
        item["woke_up"] = HealthFormat.minute(main.wokeUp)
        item["awakenings"] = main.awakenings
        let inBed = main.end.timeIntervalSince(main.start)
        item["in_bed_minutes"] = Int((inBed / 60).rounded())
        item["efficiency_percent"] = Int((main.asleep / inBed * 100).rounded())
        if night.sessions.count > 1 {
            item["sessions"] = night.sessions.sorted { $0.start < $1.start }.map { ["start": HealthFormat.minute($0.start), "end": HealthFormat.minute($0.end), "asleep_minutes": Int(($0.asleep / 60).rounded())] as [String: Any] }
        }
        if segments {
            item["stages"] = ["columns": ["start", "end", "stage"], "rows": night.sessions.flatMap(\.segments).sorted { $0.start < $1.start }.map { [HealthFormat.minute($0.start), HealthFormat.clock($0.end), $0.stage] }] as [String: Any]
        }
        guard vitals else { return item }
        let during = HKQuery.predicateForSamples(withStart: main.fellAsleep, end: main.wokeUp, options: .strictStartDate)
        for (name, figures) in [("heart_rate", ["avg", "min"]), ("hrv_sdnn", ["avg"]), ("respiratory_rate", ["avg"]), ("blood_oxygen", ["avg", "min"])] {
            let type = HealthCatalog.named(name)
            guard let statistics = try await HealthReader.statistics(type, during) else { continue }
            if figures.contains("avg") { item.put("\(name)_avg", HealthReader.average(statistics, type).map(HealthFormat.number)) }
            if figures.contains("min") { item.put("\(name)_min", statistics.minimumQuantity().map { HealthFormat.number(type.value($0)) }) }
        }
        // One value for the whole night, so it starts and ends with it.
        let around = HKQuery.predicateForSamples(withStart: main.start.addingTimeInterval(-3600), end: main.end.addingTimeInterval(3600), options: [])
        for name in ["sleeping_wrist_temperature", "sleeping_breathing_disturbances"] {
            let type = HealthCatalog.named(name)
            if let sample = try await HealthReader.samples(type.sampleType!, around, limit: 1).first as? HKQuantitySample { item[name] = HealthFormat.number(type.value(sample.quantity)) }
        }
        return item
    }
}
