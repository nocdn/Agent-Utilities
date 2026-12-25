import Contacts
import CoreLocation
import CoreMotion
import EventKit
import Foundation
import MapKit
import Network
import UIKit
import UserNotifications

/// A failed command, reported to the agent as `{ code, message }`.
struct CommandError: Error {
    var code: String
    var message: String
    /// For `permission_needed`: the iOS permission the owner has to grant ("Reminders", "Contacts"…).
    var feature: String?

    static func invalid(_ message: String) -> CommandError { CommandError(code: "invalid", message: message) }
    static func notFound(_ message: String) -> CommandError { CommandError(code: "not_found", message: message) }

    static func wrap(_ error: Error) -> CommandError {
        if let error = error as? CommandError { return error }
        return CommandError(code: "failed", message: (error as NSError).localizedDescription)
    }
}

/// Runs agent commands on the phone. Shared by the app and the notification service extension.
/// `interactive` is true when the app is in the foreground and may show iOS permission prompts; otherwise
/// a missing permission is reported as `permission_needed` so the owner can be asked to open the app.
enum CommandExecutor {
    static let commands = Set([
        "list_reminder_lists", "list_reminders", "get_reminder", "create_reminder", "create_reminders", "update_reminder",
        "complete_reminder", "delete_reminder", "create_reminder_list", "update_reminder_list", "delete_reminder_list", "search_contacts", "get_motion_activity", "get_steps", "get_device_status",
        "get_battery_level", "search_locations",
    ]).union(HealthReader.commands)

    /// Commands that only read data. They never leave a notification behind (their fallback push is passive
    /// and removed once answered); only changes get a receipt.
    static let readOnly = Set([
        "list_reminder_lists", "list_reminders", "get_reminder", "search_contacts", "get_motion_activity", "get_steps", "get_device_status",
        "get_battery_level", "search_locations",
    ]).union(HealthReader.commands)

    /// Reads that include the battery: these can leave a receipt (Settings → Battery checks).
    static let batteryReads: Set<String> = ["get_battery_level", "get_device_status"]
    static let batteryThread = "battery-access"

    /// The notification thread of this read's receipt, if the owner wants to be told about it (Settings → Notifications).
    /// The server's own checks for a battery trigger (`background`) never leave one: no agent saw the level.
    static func receiptThread(_ command: String, params: [String: Any]) -> String? {
        if AppSettings.notifyOnBatteryAccess, batteryReads.contains(command), params["background"] as? Bool != true { return batteryThread }
        if AppSettings.notifyOnHealthAccess, HealthReader.commands.contains(command) { return HealthReader.thread }
        return nil
    }

    /// Thread of the passive pushes for read-only commands.
    static let readsThread = "agent-reads"

    /// Removes the passive notifications left by read-only commands.
    static func clearReadNotifications() async { await clearNotifications(thread: readsThread) }

    static func clearNotifications(thread: String) async {
        let center = UNUserNotificationCenter.current()
        let ids = await center.deliveredNotifications()
            .filter { $0.request.content.threadIdentifier == thread }
            .map(\.request.identifier)
        if ids.isEmpty == false { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }

    static func run(_ command: String, params: [String: Any], interactive: Bool) async throws -> [String: Any] {
        switch command {
        case "list_reminder_lists": return try await Reminders(interactive: interactive).lists()
        case "list_reminders": return try await Reminders(interactive: interactive).list(params)
        case "get_reminder": return try await Reminders(interactive: interactive).get(params)
        case "create_reminder": return try await Reminders(interactive: interactive).create(params)
        case "create_reminders": return try await Reminders(interactive: interactive).createMany(params)
        case "update_reminder": return try await Reminders(interactive: interactive).update(params)
        case "complete_reminder": return try await Reminders(interactive: interactive).update(["id": params["id"] ?? "", "completed": true])
        case "delete_reminder": return try await Reminders(interactive: interactive).delete(params)
        case "create_reminder_list": return try await Reminders(interactive: interactive).createList(params)
        case "update_reminder_list": return try await Reminders(interactive: interactive).updateList(params)
        case "delete_reminder_list": return try await Reminders(interactive: interactive).deleteList(params)
        case "search_contacts": return try await Contacts.search(params, interactive: interactive)
        case "get_motion_activity": return try await Motion.activity(params, interactive: interactive)
        case "get_steps": return try await Motion.steps(params, interactive: interactive)
        case "get_device_status": return await DeviceStatus.current()
        case "get_battery_level": return await DeviceInfo.battery
        case "search_locations": return try await LocationSearch.search(params)
        case _ where HealthReader.commands.contains(command):
            let result = try await HealthReader.run(command, params: params, interactive: interactive)
            await clearNotifications(thread: HealthReader.unlockThread)
            return result
        default: throw CommandError(code: "unknown_command", message: "This version of the app doesn't support \(command). Update Agent Utilities.")
        }
    }

    /// Permission and toggle state of every feature, reported to the server in `hello`.
    static func features() -> [String: [String: Any]] {
        [
            "reminders": ["enabled": AppSettings.remindersEnabled, "authorization": Reminders.authorizationDescription],
            "contacts": ["enabled": AppSettings.contactsEnabled, "authorization": Contacts.authorizationDescription],
            "motion": ["enabled": AppSettings.motionEnabled, "authorization": Motion.authorizationDescription],
            "health": ["enabled": AppSettings.healthEnabled, "authorization": HealthAccess.authorizationDescription],
        ]
    }

    /// Notification text describing what a finished command did, e.g. "Reminder added" / "“Buy milk” · today 17:30".
    static func summary(_ command: String, params: [String: Any], result: [String: Any]) -> RequestClaims.Summary {
        let reminder = result["reminder"] as? [String: Any]
        let name = (reminder?["title"] as? String ?? params["title"] as? String).map { "“\($0)”" } ?? "A reminder"
        switch command {
        case "create_reminder":
            var parts = [name]
            if let due = reminder?["due"] as? String, let text = Dates.friendly(due) { parts.append(text) }
            if let list = reminder?["list"] as? String { parts.append(list) }
            return .init(title: "Reminder added", body: parts.joined(separator: " · "))
        case "create_reminders":
            let titles = (result["reminders"] as? [[String: Any]] ?? []).compactMap { $0["title"] as? String }
            let list = (result["reminders"] as? [[String: Any]])?.first?["list"] as? String
            return .init(
                title: titles.count == 1 ? "Reminder added" : "\(titles.count) reminders added",
                body: titles.map { "“\($0)”" }.joined(separator: ", ") + (list.map { " · \($0)" } ?? "")
            )
        case "get_reminder":
            return .init(title: "Reminder shared", body: "An agent read \(name).")
        case "update_reminder":
            return .init(title: "Reminder updated", body: name)
        case "complete_reminder":
            return .init(title: "Reminder completed", body: name)
        case "delete_reminder":
            return .init(title: "Reminder deleted", body: (result["title"] as? String).map { "“\($0)”" } ?? "A reminder was deleted.")
        case "create_reminder_list":
            return .init(title: "Reminder list created", body: (params["title"] as? String).map { "“\($0)”" } ?? "")
        case "update_reminder_list":
            return .init(title: "Reminder list updated", body: ((result["list"] as? [String: Any])?["title"] as? String).map { "“\($0)”" } ?? "")
        case "delete_reminder_list":
            return .init(title: "Reminder list deleted", body: (result["title"] as? String).map { "“\($0)”" } ?? "")
        case "list_reminders":
            return .init(title: "Reminders shared", body: "An agent read \(result["count"] as? Int ?? 0) of your reminders.")
        case "list_reminder_lists":
            return .init(title: "Reminder lists shared", body: "An agent read the names of your reminder lists.")
        case "search_contacts":
            let query = (params["query"] as? String).map { "“\($0)”" } ?? "a contact"
            return .init(title: "Contacts searched", body: "An agent looked up \(query) in your contacts (\(result["count"] as? Int ?? 0) found).")
        case "get_motion_activity":
            return .init(title: "Motion activity shared", body: "An agent read your recent motion activity.")
        case "get_steps":
            return .init(title: "Steps shared", body: "An agent read your step count (\(result["steps"] as? Int ?? 0) steps).")
        case "get_device_status":
            return .init(title: "Status shared", body: "An agent checked your iPhone's battery and status.")
        case "get_battery_level":
            let level = (result["level"] as? Double).flatMap { $0 >= 0 ? "\(Int(($0 * 100).rounded()))%" : nil }
            let state = ["charging": "charging", "full": "fully charged"][result["state"] as? String ?? ""]
            let reading = [level, state].compactMap { $0 }.joined(separator: ", ")
            return .init(title: "Battery checked", body: "An agent checked your battery level\(reading.isEmpty ? "" : " (\(reading))").")
        case "search_locations":
            let query = (params["query"] as? String).map { "“\($0)”" } ?? "a place"
            return .init(title: "Maps searched", body: "An agent looked up \(query) in Apple Maps (\(result["count"] as? Int ?? 0) found).")
        case _ where HealthReader.commands.contains(command):
            return .init(title: "Health data read", body: "An agent read \(HealthReader.subject(command, params: params)).")
        default:
            return .init(title: "Agent request", body: "An agent ran \(command).")
        }
    }

    /// The question shown when a command can't run until the owner opens the app.
    static func prompt(_ command: String, params: [String: Any], error: CommandError) -> RequestClaims.Summary {
        let quoted = { (key: String) in (params[key] as? String).map { " “\($0.prefix(80))”" } ?? "" }
        let action: String
        switch command {
        case "create_reminder": action = "add the reminder\(quoted("title"))"
        case "create_reminders": action = "add \((params["reminders"] as? [Any])?.count ?? 0) reminders"
        case "get_reminder": action = "read a reminder"
        case "update_reminder_list": action = "change a reminder list"
        case "delete_reminder_list": action = "delete the reminder list\(quoted("list"))"
        case "update_reminder": action = "update a reminder"
        case "complete_reminder": action = "complete a reminder"
        case "delete_reminder": action = "delete a reminder"
        case "list_reminders": action = "read your reminders"
        case "list_reminder_lists": action = "read your reminder lists"
        case "create_reminder_list": action = "create the reminder list\(quoted("title"))"
        case "search_contacts": action = "look up\(quoted("query").isEmpty ? " a contact" : quoted("query")) in your contacts"
        case "get_motion_activity": action = "read your motion activity"
        case "get_steps": action = "read your step count"
        case _ where HealthReader.commands.contains(command): action = "read \(HealthReader.subject(command, params: params))"
        default: action = "run a command"
        }
        if error.code == HealthAccess.locked.code {
            return .init(title: "Unlock to share Health data", body: "An agent wants to \(action). Unlock your iPhone and tap here to let it.")
        }
        let feature = error.feature.map { "Tap to allow \($0) access." } ?? "Tap to continue."
        return .init(title: "Agent request", body: "An agent wants to \(action). \(feature)")
    }
}

// MARK: - Reminders

private struct Reminders {
    let interactive: Bool

    static var authorizationDescription: String {
        switch EKEventStore.authorizationStatus(for: .reminder) {
        case .fullAccess: return "full_access"
        case .writeOnly: return "write_only"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    /// An event store created after access was granted (stores created before don't see any data).
    private func store() async throws -> EKEventStore {
        guard AppSettings.remindersEnabled else {
            throw CommandError(code: "feature_disabled", message: "Reminders access is turned off in the Agent Utilities app (Settings → Agent Access).")
        }
        switch EKEventStore.authorizationStatus(for: .reminder) {
        case .fullAccess:
            return EKEventStore()
        case .notDetermined:
            guard interactive else {
                throw CommandError(code: "permission_needed", message: "Reminders access hasn't been granted yet. The owner was asked to open the app to allow it.", feature: "Reminders")
            }
            let granted = (try? await EKEventStore().requestFullAccessToReminders()) ?? false
            guard granted else { throw CommandError(code: "denied", message: "The owner did not allow access to Reminders.") }
            return EKEventStore()
        default:
            throw CommandError(code: "denied", message: "Access to Reminders is turned off for Agent Utilities in iOS Settings → Privacy & Security → Reminders.")
        }
    }

    func lists() async throws -> [String: Any] {
        let store = try await store()
        let calendars = store.calendars(for: .reminder)
        let open = await fetch(store, store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: nil))
        var counts: [String: Int] = [:]
        for reminder in open { counts[reminder.calendar.calendarIdentifier, default: 0] += 1 }
        let defaultID = store.defaultCalendarForNewReminders()?.calendarIdentifier
        return [
            "lists": calendars
                .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
                .map { calendar -> [String: Any] in
                    var item = Self.describe(calendar)
                    item["open_reminders"] = counts[calendar.calendarIdentifier] ?? 0
                    item["is_default"] = calendar.calendarIdentifier == defaultID
                    return item
                },
            "default_list": store.defaultCalendarForNewReminders()?.title ?? NSNull(),
        ]
    }

    func list(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        let calendars = try (params["list"] as? String).map { [try resolveList($0, in: store)] }
        let status = params["status"] as? String ?? "incomplete"
        let dueBefore = try (params["due_before"] as? String).map { try Dates.parseOrThrow($0, field: "due_before").date }
        let dueAfter = try (params["due_after"] as? String).map { try Dates.parseOrThrow($0, field: "due_after").date }
        let query = (params["query"] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
        let limit = min(max(Self.int(params["limit"]) ?? 50, 1), 500)

        var reminders: [EKReminder]
        switch status {
        case "completed":
            reminders = await fetch(store, store.predicateForCompletedReminders(withCompletionDateStarting: nil, ending: nil, calendars: calendars))
        case "all":
            reminders = await fetch(store, store.predicateForReminders(in: calendars))
        default:
            reminders = await fetch(store, store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: nil, calendars: calendars))
        }

        reminders = reminders.filter { reminder in
            if dueBefore != nil || dueAfter != nil {
                guard let due = Self.dueDate(reminder, allDayAs: 0) else { return false }
                if let dueBefore, due >= dueBefore { return false }
                if let dueAfter, due < dueAfter { return false }
            }
            if query.isEmpty == false {
                let haystack = "\(reminder.title ?? "")\n\(reminder.notes ?? "")"
                if haystack.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) == nil { return false }
            }
            return true
        }
        reminders.sort { a, b in
            if a.isCompleted != b.isCompleted { return b.isCompleted }
            if a.isCompleted {
                return (a.completionDate ?? .distantPast) > (b.completionDate ?? .distantPast)
            }
            switch (Self.dueDate(a, allDayAs: 0), Self.dueDate(b, allDayAs: 0)) {
            case let (x?, y?) where x != y: return x < y
            case (_?, nil): return true
            case (nil, _?): return false
            default: return (a.creationDate ?? .distantPast) < (b.creationDate ?? .distantPast)
            }
        }
        let page = reminders.prefix(limit)
        return [
            "count": page.count,
            "total_matching": reminders.count,
            "time_zone": TimeZone.current.identifier,
            "reminders": page.map(Self.describe),
        ]
    }

    func create(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        guard let title = (params["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), title.isEmpty == false else {
            throw CommandError.invalid("title is required.")
        }
        let reminder = EKReminder(eventStore: store)
        reminder.title = title
        if params["list"] == nil {
            guard let calendar = store.defaultCalendarForNewReminders() else {
                throw CommandError(code: "failed", message: "There is no default Reminders list. Pass `list`.")
            }
            reminder.calendar = calendar
        }
        try apply(params, to: reminder, in: store, isNew: true)
        do {
            try store.save(reminder, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't save the reminder: \(error.localizedDescription)")
        }
        return ["created": true, "reminder": Self.describe(reminder)]
    }

    func get(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        return ["reminder": Self.describe(try find(params["id"], in: store))]
    }

    /// Adds several reminders in one go. All are checked first and saved together, so a bad entry saves nothing.
    func createMany(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        guard let items = params["reminders"] as? [[String: Any]], items.isEmpty == false else {
            throw CommandError.invalid("reminders must be a non-empty array.")
        }
        guard items.count <= 100 else { throw CommandError.invalid("At most 100 reminders per call.") }
        var created: [EKReminder] = []
        do {
            for (index, var item) in items.enumerated() {
                if item["list"] == nil, let list = params["list"] { item["list"] = list }
                guard let title = (item["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), title.isEmpty == false else {
                    throw CommandError.invalid("reminders[\(index)].title is required.")
                }
                let reminder = EKReminder(eventStore: store)
                reminder.title = title
                if item["list"] == nil {
                    guard let calendar = store.defaultCalendarForNewReminders() else {
                        throw CommandError(code: "failed", message: "There is no default Reminders list. Pass `list`.")
                    }
                    reminder.calendar = calendar
                }
                do {
                    try apply(item, to: reminder, in: store, isNew: true)
                } catch let error as CommandError {
                    throw CommandError(code: error.code, message: "reminders[\(index)]: \(error.message)")
                }
                try store.save(reminder, commit: false)
                created.append(reminder)
            }
            try store.commit()
        } catch {
            store.reset()
            if let error = error as? CommandError { throw error }
            throw CommandError(code: "failed", message: "Couldn't save the reminders: \(error.localizedDescription)")
        }
        return ["created": created.count, "reminders": created.map(Self.describe)]
    }

    func update(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        let reminder = try find(params["id"], in: store)
        if let title = params["title"] as? String {
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.isEmpty == false else { throw CommandError.invalid("title can't be empty.") }
            reminder.title = trimmed
        }
        try apply(params, to: reminder, in: store, isNew: false)
        if let completed = params["completed"] as? Bool { reminder.isCompleted = completed }
        do {
            try store.save(reminder, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't save the reminder: \(error.localizedDescription)")
        }
        return ["updated": true, "reminder": Self.describe(reminder)]
    }

    func delete(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        let reminder = try find(params["id"], in: store)
        let title = reminder.title ?? ""
        let id = reminder.calendarItemIdentifier
        do {
            try store.remove(reminder, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't delete the reminder: \(error.localizedDescription)")
        }
        return ["deleted": true, "id": id, "title": title]
    }

    func createList(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        guard let title = (params["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), title.isEmpty == false else {
            throw CommandError.invalid("title is required.")
        }
        let calendar = EKCalendar(for: .reminder, eventStore: store)
        calendar.title = title
        if let hex = params["color"] as? String {
            guard let color = Self.color(hex: hex) else { throw CommandError.invalid("color must be a hex colour like #FF9500.") }
            calendar.cgColor = color
        }
        // Prefer the account that holds the default list (normally iCloud) so the list syncs.
        guard let source = store.defaultCalendarForNewReminders()?.source
            ?? store.sources.first(where: { $0.sourceType == .calDAV })
            ?? store.sources.first(where: { $0.sourceType == .local }) else {
            throw CommandError(code: "failed", message: "No Reminders account is available on this iPhone.")
        }
        calendar.source = source
        do {
            try store.saveCalendar(calendar, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't create the list: \(error.localizedDescription)")
        }
        return ["created": true, "list": Self.describe(calendar)]
    }

    func updateList(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        guard let name = params["list"] as? String else { throw CommandError.invalid("list is required.") }
        let calendar = try resolveList(name, in: store)
        guard calendar.allowsContentModifications else { throw CommandError.invalid("The list “\(calendar.title)” can't be changed.") }
        if let title = (params["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard title.isEmpty == false else { throw CommandError.invalid("title can't be empty.") }
            calendar.title = title
        }
        if let hex = params["color"] as? String {
            guard let color = Self.color(hex: hex) else { throw CommandError.invalid("color must be a hex colour like #FF9500.") }
            calendar.cgColor = color
        }
        do {
            try store.saveCalendar(calendar, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't update the list: \(error.localizedDescription)")
        }
        return ["updated": true, "list": Self.describe(calendar)]
    }

    func deleteList(_ params: [String: Any]) async throws -> [String: Any] {
        let store = try await store()
        guard let name = params["list"] as? String else { throw CommandError.invalid("list is required.") }
        let calendar = try resolveList(name, in: store)
        // Deleting by a fuzzy name match would be dangerous: require the exact name or id.
        guard calendar.calendarIdentifier == name || calendar.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame else {
            throw CommandError.invalid("Pass the list's exact name or id to delete it (closest match: “\(calendar.title)”).")
        }
        let count = await fetch(store, store.predicateForReminders(in: [calendar])).count
        let title = calendar.title
        do {
            try store.removeCalendar(calendar, commit: true)
        } catch {
            throw CommandError(code: "failed", message: "Couldn't delete the list: \(error.localizedDescription)")
        }
        return ["deleted": true, "title": title, "reminders_deleted": count]
    }

    // MARK: Fields

    private func apply(_ params: [String: Any], to reminder: EKReminder, in store: EKEventStore, isNew: Bool) throws {
        if let list = params["list"] as? String {
            let calendar = try resolveList(list, in: store)
            guard calendar.allowsContentModifications else { throw CommandError.invalid("The list “\(calendar.title)” is read-only.") }
            reminder.calendar = calendar
        }
        if let notes = params["notes"] as? String { reminder.notes = notes.isEmpty ? nil : notes }
        if let link = params["url"] as? String {
            if link.isEmpty {
                reminder.url = nil
            } else {
                guard let url = URL(string: link) else { throw CommandError.invalid("url is not a valid URL.") }
                reminder.url = url
            }
        }
        if let priority = params["priority"] as? String {
            switch priority {
            case "high": reminder.priority = 1
            case "medium": reminder.priority = 5
            case "low": reminder.priority = 9
            case "none": reminder.priority = 0
            default: throw CommandError.invalid("priority must be none, low, medium or high.")
            }
        }

        // Due date. Remember the old one so alerts that were tied to it can follow it.
        let oldDue = Self.dueDate(reminder, allDayAs: nil)
        var dueChanged = false
        if let due = params["due"] as? String {
            dueChanged = true
            if due.isEmpty {
                reminder.dueDateComponents = nil
                reminder.startDateComponents = nil
            } else {
                let parsed = try Dates.parseOrThrow(due, field: "due")
                var calendar = Calendar.current
                calendar.timeZone = parsed.timeZone ?? .current
                let components: DateComponents
                if parsed.allDay {
                    components = calendar.dateComponents([.calendar, .year, .month, .day], from: parsed.date)
                } else {
                    var local = Calendar.current
                    local.timeZone = .current
                    components = local.dateComponents([.calendar, .timeZone, .year, .month, .day, .hour, .minute], from: parsed.date)
                }
                reminder.dueDateComponents = components
                reminder.startDateComponents = nil
            }
        }
        let newDue = Self.dueDate(reminder, allDayAs: nil)

        if params.keys.contains("recurrence") {
            for rule in reminder.recurrenceRules ?? [] { reminder.removeRecurrenceRule(rule) }
            if let recurrence = params["recurrence"] as? [String: Any] {
                guard reminder.dueDateComponents != nil else { throw CommandError.invalid("A repeating reminder needs a due date.") }
                reminder.addRecurrenceRule(try Self.rule(recurrence))
            }
        }

        // Time-based alerts.
        let timeAlarms = { reminder.alarms?.filter { $0.structuredLocation == nil } ?? [] }
        let removeTimeAlarms = { for alarm in timeAlarms() { reminder.removeAlarm(alarm) } }
        if let alarms = params["alarms"] as? [[String: Any]] {
            removeTimeAlarms()
            for spec in alarms {
                if let at = spec["at"] as? String {
                    reminder.addAlarm(EKAlarm(absoluteDate: try Dates.parseOrThrow(at, field: "alarms.at").date))
                } else if let minutes = Self.double(spec["minutes_before"]) {
                    guard let base = Self.dueDate(reminder, allDayAs: 9) else {
                        throw CommandError.invalid("alarms with minutes_before need a due date.")
                    }
                    reminder.addAlarm(EKAlarm(absoluteDate: base.addingTimeInterval(-minutes * 60)))
                } else {
                    throw CommandError.invalid("Each alarm needs `at` or `minutes_before`.")
                }
            }
        } else {
            let notify = params["notify"] as? Bool
            if notify == false {
                removeTimeAlarms()
            } else {
                if dueChanged {
                    if let oldDue, let newDue {
                        // Keep "remind me 10 minutes before" style alerts relative to the new due time.
                        for alarm in timeAlarms() {
                            if let date = alarm.absoluteDate { alarm.absoluteDate = date.addingTimeInterval(newDue.timeIntervalSince(oldDue)) }
                        }
                    } else if newDue == nil {
                        removeTimeAlarms()
                    }
                }
                let wantsAlert = notify == true || (isNew && notify == nil) || (dueChanged && oldDue != nil)
                if wantsAlert, timeAlarms().isEmpty {
                    if let newDue {
                        reminder.addAlarm(EKAlarm(absoluteDate: newDue))
                    } else if notify == true, let morning = Self.dueDate(reminder, allDayAs: 9) {
                        reminder.addAlarm(EKAlarm(absoluteDate: morning))
                    }
                }
            }
        }

        if params.keys.contains("location_alarm") {
            for alarm in reminder.alarms ?? [] where alarm.structuredLocation != nil { reminder.removeAlarm(alarm) }
            if let spec = params["location_alarm"] as? [String: Any] {
                guard let latitude = Self.double(spec["latitude"]), let longitude = Self.double(spec["longitude"]),
                      (-90...90).contains(latitude), (-180...180).contains(longitude) else {
                    throw CommandError.invalid("location_alarm needs a valid latitude and longitude.")
                }
                let place = EKStructuredLocation(title: (spec["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Location")
                place.geoLocation = CLLocation(latitude: latitude, longitude: longitude)
                place.radius = min(max(Self.double(spec["radius_meters"]) ?? 150, 50), 50_000)
                let alarm = EKAlarm()
                alarm.structuredLocation = place
                alarm.proximity = spec["trigger"] as? String == "leaving" ? .leave : .enter
                reminder.addAlarm(alarm)
            }
        }
    }

    private func find(_ id: Any?, in store: EKEventStore) throws -> EKReminder {
        guard let id = id as? String, id.isEmpty == false else { throw CommandError.invalid("id is required.") }
        guard let reminder = store.calendarItem(withIdentifier: id) as? EKReminder else {
            throw CommandError.notFound("No reminder with id \(id). Use list_reminders to find it.")
        }
        return reminder
    }

    private func resolveList(_ name: String, in store: EKEventStore) throws -> EKCalendar {
        let calendars = store.calendars(for: .reminder)
        if let match = calendars.first(where: { $0.calendarIdentifier == name }) { return match }
        let exact = calendars.filter { $0.title.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame }
        if let match = exact.first { return match }
        let partial = calendars.filter { $0.title.range(of: name, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
        if partial.count == 1 { return partial[0] }
        let names = calendars.map(\.title).sorted().joined(separator: ", ")
        throw CommandError.notFound("No reminder list called “\(name)”. Lists: \(names).")
    }

    private func fetch(_ store: EKEventStore, _ predicate: NSPredicate) async -> [EKReminder] {
        await withCheckedContinuation { continuation in
            store.fetchReminders(matching: predicate) { continuation.resume(returning: $0 ?? []) }
        }
    }

    // MARK: Serialisation

    /// The due date as an instant. All-day reminders have no time; `allDayAs` picks an hour for them, or nil to skip them.
    static func dueDate(_ reminder: EKReminder, allDayAs hour: Int?) -> Date? {
        guard var components = reminder.dueDateComponents else { return nil }
        if components.hour == nil {
            guard let hour else { return nil }
            components.hour = hour
            components.minute = 0
        }
        return (components.calendar ?? .current).date(from: components)
    }

    static func describe(_ reminder: EKReminder) -> [String: Any] {
        var item: [String: Any] = [
            "id": reminder.calendarItemIdentifier,
            "title": reminder.title ?? "",
            "list": reminder.calendar?.title ?? "",
            "list_id": reminder.calendar?.calendarIdentifier ?? "",
            "completed": reminder.isCompleted,
            "priority": priorityName(reminder.priority),
        ]
        if let notes = reminder.notes, notes.isEmpty == false { item["notes"] = notes }
        if let url = reminder.url { item["url"] = url.absoluteString }
        if let components = reminder.dueDateComponents {
            if components.hour == nil, let date = (components.calendar ?? .current).date(from: components) {
                item["due"] = Dates.day(date)
                item["all_day"] = true
            } else if let date = (components.calendar ?? .current).date(from: components) {
                item["due"] = Dates.iso(date)
                item["all_day"] = false
            }
        }
        if let date = reminder.completionDate { item["completed_at"] = Dates.iso(date) }
        if let date = reminder.creationDate { item["created_at"] = Dates.iso(date) }
        if let date = reminder.lastModifiedDate { item["modified_at"] = Dates.iso(date) }
        let alarms = (reminder.alarms ?? []).map { alarm -> [String: Any] in
            if let place = alarm.structuredLocation {
                var location: [String: Any] = ["name": place.title ?? "", "radius_meters": place.radius]
                if let geo = place.geoLocation {
                    location["latitude"] = geo.coordinate.latitude
                    location["longitude"] = geo.coordinate.longitude
                }
                location["trigger"] = alarm.proximity == .leave ? "leaving" : "arriving"
                return ["location": location]
            }
            if let date = alarm.absoluteDate { return ["at": Dates.iso(date)] }
            return ["minutes_before": -alarm.relativeOffset / 60]
        }
        if alarms.isEmpty == false { item["alarms"] = alarms }
        if let rule = reminder.recurrenceRules?.first { item["recurrence"] = describe(rule) }
        return item
    }

    static func describe(_ calendar: EKCalendar) -> [String: Any] {
        [
            "id": calendar.calendarIdentifier,
            "title": calendar.title,
            "color": hex(calendar.cgColor),
            "account": calendar.source?.title ?? "",
            "read_only": calendar.allowsContentModifications == false,
        ]
    }

    private static func describe(_ rule: EKRecurrenceRule) -> [String: Any] {
        let frequency: String
        switch rule.frequency {
        case .daily: frequency = "daily"
        case .weekly: frequency = "weekly"
        case .monthly: frequency = "monthly"
        case .yearly: frequency = "yearly"
        @unknown default: frequency = "unknown"
        }
        var item: [String: Any] = ["frequency": frequency, "interval": rule.interval]
        if let days = rule.daysOfTheWeek, days.isEmpty == false {
            item["days_of_week"] = days.compactMap { day in weekdays.first(where: { $0.value == day.dayOfTheWeek })?.key }
        }
        if let end = rule.recurrenceEnd {
            if let date = end.endDate { item["end_date"] = Dates.day(date) } else { item["count"] = end.occurrenceCount }
        }
        return item
    }

    private static let weekdays: [String: EKWeekday] = [
        "mon": .monday, "tue": .tuesday, "wed": .wednesday, "thu": .thursday, "fri": .friday, "sat": .saturday, "sun": .sunday,
    ]

    private static func rule(_ spec: [String: Any]) throws -> EKRecurrenceRule {
        let frequency: EKRecurrenceFrequency
        switch spec["frequency"] as? String {
        case "daily": frequency = .daily
        case "weekly": frequency = .weekly
        case "monthly": frequency = .monthly
        case "yearly": frequency = .yearly
        default: throw CommandError.invalid("recurrence.frequency must be daily, weekly, monthly or yearly.")
        }
        let interval = max(int(spec["interval"]) ?? 1, 1)
        var days: [EKRecurrenceDayOfWeek]?
        if let names = spec["days_of_week"] as? [String], names.isEmpty == false {
            days = try names.map { name in
                guard let day = weekdays[name.lowercased().prefix(3).description] else {
                    throw CommandError.invalid("Unknown day “\(name)” in recurrence.days_of_week.")
                }
                return EKRecurrenceDayOfWeek(day)
            }
        }
        var end: EKRecurrenceEnd?
        if let endDate = spec["end_date"] as? String {
            let parsed = try Dates.parseOrThrow(endDate, field: "recurrence.end_date")
            // Inclusive: repeat through the whole end day.
            end = EKRecurrenceEnd(end: parsed.allDay ? Calendar.current.date(byAdding: DateComponents(day: 1, second: -1), to: parsed.date) ?? parsed.date : parsed.date)
        } else if let count = int(spec["count"]), count > 0 {
            end = EKRecurrenceEnd(occurrenceCount: count)
        }
        return EKRecurrenceRule(
            recurrenceWith: frequency, interval: interval, daysOfTheWeek: days, daysOfTheMonth: nil,
            monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end
        )
    }

    private static func priorityName(_ value: Int) -> String {
        switch value {
        case 1...4: return "high"
        case 5: return "medium"
        case 6...9: return "low"
        default: return "none"
        }
    }

    static func int(_ value: Any?) -> Int? {
        if let value = value as? Int { return value }
        if let value = value as? Double, value.isFinite { return Int(value) }
        if let value = value as? String { return Int(value) }
        return nil
    }

    static func double(_ value: Any?) -> Double? {
        if let value = value as? Double { return value }
        if let value = value as? Int { return Double(value) }
        if let value = value as? String { return Double(value) }
        return nil
    }

    private static func hex(_ color: CGColor?) -> String {
        guard let color else { return "" }
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        UIColor(cgColor: color).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        let clamp = { (value: CGFloat) in Int((min(max(value, 0), 1) * 255).rounded()) }
        return String(format: "#%02X%02X%02X", clamp(red), clamp(green), clamp(blue))
    }

    private static func color(hex: String) -> CGColor? {
        var text = hex.trimmingCharacters(in: .whitespaces)
        if text.hasPrefix("#") { text.removeFirst() }
        guard text.count == 6, let value = UInt32(text, radix: 16) else { return nil }
        return UIColor(
            red: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255,
            blue: CGFloat(value & 0xFF) / 255, alpha: 1
        ).cgColor
    }
}

// MARK: - Contacts

private enum Contacts {
    static var authorizationDescription: String {
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized: return "authorized"
        case .limited: return "limited"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    static func search(_ params: [String: Any], interactive: Bool) async throws -> [String: Any] {
        guard AppSettings.contactsEnabled else {
            throw CommandError(code: "feature_disabled", message: "Contacts access is turned off in the Agent Utilities app (Settings → Agent Access).")
        }
        switch CNContactStore.authorizationStatus(for: .contacts) {
        case .authorized, .limited:
            break
        case .notDetermined:
            guard interactive else {
                throw CommandError(code: "permission_needed", message: "Contacts access hasn't been granted yet. The owner was asked to open the app to allow it.", feature: "Contacts")
            }
            let granted = (try? await CNContactStore().requestAccess(for: .contacts)) ?? false
            guard granted else { throw CommandError(code: "denied", message: "The owner did not allow access to Contacts.") }
        default:
            throw CommandError(code: "denied", message: "Access to Contacts is turned off for Agent Utilities in iOS Settings → Privacy & Security → Contacts.")
        }

        guard let query = (params["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), query.isEmpty == false else {
            throw CommandError.invalid("query is required.")
        }
        let limit = min(max(Reminders.int(params["limit"]) ?? 10, 1), 50)
        let store = CNContactStore()
        let keys: [CNKeyDescriptor] = [
            CNContactIdentifierKey, CNContactNamePrefixKey, CNContactGivenNameKey, CNContactMiddleNameKey, CNContactFamilyNameKey,
            CNContactNameSuffixKey, CNContactNicknameKey, CNContactOrganizationNameKey, CNContactDepartmentNameKey, CNContactJobTitleKey,
            CNContactPhoneNumbersKey, CNContactEmailAddressesKey, CNContactPostalAddressesKey, CNContactUrlAddressesKey,
            CNContactBirthdayKey, CNContactDatesKey, CNContactRelationsKey, CNContactTypeKey,
        ] as [CNKeyDescriptor] + [CNContactFormatter.descriptorForRequiredKeys(for: .fullName)]

        let digits = query.filter(\.isNumber)
        let looksLikePhone = digits.count >= 5 && query.contains(where: \.isLetter) == false
        let predicate: NSPredicate
        if query.contains("@") {
            predicate = CNContact.predicateForContacts(matchingEmailAddress: query)
        } else if looksLikePhone {
            predicate = CNContact.predicateForContacts(matching: CNPhoneNumber(stringValue: query))
        } else {
            predicate = CNContact.predicateForContacts(matchingName: query)
        }

        let found: [CNContact] = try await Task.detached(priority: .userInitiated) {
            var contacts = (try? store.unifiedContacts(matching: predicate, keysToFetch: keys)) ?? []
            if contacts.isEmpty {
                // Fall back to a looser match: any part of the name, nickname or company, or phone digits.
                let request = CNContactFetchRequest(keysToFetch: keys)
                request.unifyResults = true
                do {
                    try store.enumerateContacts(with: request) { contact, stop in
                        let name = [contact.givenName, contact.middleName, contact.familyName, contact.nickname, contact.organizationName]
                            .joined(separator: " ")
                        let matchesName = name.range(of: query, options: [.caseInsensitive, .diacriticInsensitive]) != nil
                        let matchesPhone = looksLikePhone && contact.phoneNumbers.contains { $0.value.stringValue.filter(\.isNumber).hasSuffix(digits.suffix(9)) }
                        if matchesName || matchesPhone { contacts.append(contact) }
                        if contacts.count >= 200 { stop.pointee = true }
                    }
                } catch {
                    throw CommandError(code: "failed", message: "Couldn't read contacts: \(error.localizedDescription)")
                }
            }
            return contacts
        }.value

        return [
            "count": min(found.count, limit),
            "total_matching": found.count,
            "contacts": found.prefix(limit).map(describe),
        ]
    }

    private static func describe(_ contact: CNContact) -> [String: Any] {
        var item: [String: Any] = [
            "id": contact.identifier,
            "name": CNContactFormatter.string(from: contact, style: .fullName) ?? contact.organizationName,
        ]
        if contact.contactType == .organization { item["is_company"] = true }
        if contact.nickname.isEmpty == false { item["nickname"] = contact.nickname }
        if contact.organizationName.isEmpty == false { item["organization"] = contact.organizationName }
        if contact.jobTitle.isEmpty == false { item["job_title"] = contact.jobTitle }
        if contact.departmentName.isEmpty == false { item["department"] = contact.departmentName }
        let label = { (raw: String?) in raw.map { CNLabeledValue<NSString>.localizedString(forLabel: $0) } ?? "other" }
        if contact.phoneNumbers.isEmpty == false {
            item["phones"] = contact.phoneNumbers.map { ["label": label($0.label), "number": $0.value.stringValue] }
        }
        if contact.emailAddresses.isEmpty == false {
            item["emails"] = contact.emailAddresses.map { ["label": label($0.label), "address": $0.value as String] }
        }
        if contact.postalAddresses.isEmpty == false {
            let formatter = CNPostalAddressFormatter()
            item["addresses"] = contact.postalAddresses.map {
                ["label": label($0.label), "address": formatter.string(from: $0.value).replacingOccurrences(of: "\n", with: ", ")]
            }
        }
        if contact.urlAddresses.isEmpty == false {
            item["urls"] = contact.urlAddresses.map { ["label": label($0.label), "url": $0.value as String] }
        }
        if let birthday = contact.birthday {
            if let year = birthday.year, let month = birthday.month, let day = birthday.day {
                item["birthday"] = String(format: "%04d-%02d-%02d", year, month, day)
            } else if let month = birthday.month, let day = birthday.day {
                item["birthday"] = String(format: "--%02d-%02d", month, day)
            }
        }
        if contact.dates.isEmpty == false {
            item["dates"] = contact.dates.compactMap { entry -> [String: Any]? in
                let value = entry.value as DateComponents
                guard let month = value.month, let day = value.day else { return nil }
                let date = value.year.map { String(format: "%04d-%02d-%02d", $0, month, day) } ?? String(format: "--%02d-%02d", month, day)
                return ["label": label(entry.label), "date": date]
            }
        }
        if contact.contactRelations.isEmpty == false {
            item["relations"] = contact.contactRelations.map { ["label": label($0.label), "name": $0.value.name] }
        }
        return item
    }
}

// MARK: - Motion

private enum Motion {
    static var authorizationDescription: String {
        switch CMMotionActivityManager.authorizationStatus() {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not_determined"
        @unknown default: return "unknown"
        }
    }

    private static func checkAccess(interactive: Bool) throws {
        guard AppSettings.motionEnabled else {
            throw CommandError(code: "feature_disabled", message: "Motion & Fitness access is turned off in the Agent Utilities app (Settings → Agent Access).")
        }
        switch CMMotionActivityManager.authorizationStatus() {
        case .authorized: return
        // In the foreground the query itself shows the iOS prompt and waits for the answer.
        case .notDetermined where interactive: return
        case .notDetermined:
            throw CommandError(code: "permission_needed", message: "Motion & Fitness access hasn't been granted yet. The owner was asked to open the app to allow it.", feature: "Motion & Fitness")
        default:
            throw CommandError(code: "denied", message: "Motion & Fitness access is turned off for Agent Utilities in iOS Settings → Privacy & Security → Motion & Fitness.")
        }
    }

    private static func mapError(_ error: Error) -> CommandError {
        let nsError = error as NSError
        if nsError.domain == CMErrorDomain, nsError.code == Int(CMErrorMotionActivityNotAuthorized.rawValue) {
            return CommandError(code: "denied", message: "The owner did not allow Motion & Fitness access.")
        }
        return CommandError(code: "failed", message: nsError.localizedDescription)
    }

    static func activity(_ params: [String: Any], interactive: Bool) async throws -> [String: Any] {
        try checkAccess(interactive: interactive)
        guard CMMotionActivityManager.isActivityAvailable() else {
            throw CommandError(code: "unavailable", message: "Motion activity isn't available on this device.")
        }
        let hours = min(max(Reminders.double(params["hours"]) ?? 3, 0.25), 168)
        let end = Date()
        let start = end.addingTimeInterval(-hours * 3600)
        let manager = CMMotionActivityManager()
        let activities: [CMMotionActivity] = try await withCheckedThrowingContinuation { continuation in
            manager.queryActivityStarting(from: start, to: end, to: OperationQueue()) { activities, error in
                if let error { continuation.resume(throwing: mapError(error)) } else { continuation.resume(returning: activities ?? []) }
            }
        }

        // Merge the raw samples into segments of one activity each.
        struct Segment { var activity: String; var start: Date; var end: Date; var confidence: Int }
        var segments: [Segment] = []
        for (index, sample) in activities.enumerated() {
            // An unclassified sample usually continues whatever came before it.
            let kind = name(sample) == "unknown" ? (segments.last?.activity ?? "unknown") : name(sample)
            let sampleEnd = index + 1 < activities.count ? activities[index + 1].startDate : end
            if var last = segments.last, last.activity == kind {
                last.end = sampleEnd
                last.confidence = max(last.confidence, sample.confidence.rawValue)
                segments[segments.count - 1] = last
            } else {
                segments.append(Segment(activity: kind, start: max(sample.startDate, start), end: sampleEnd, confidence: sample.confidence.rawValue))
            }
        }
        var totals: [String: Double] = [:]
        for segment in segments { totals[segment.activity, default: 0] += segment.end.timeIntervalSince(segment.start) / 60 }
        let confidence = ["low", "medium", "high"]
        var result: [String: Any] = [
            "hours": hours,
            "minutes_by_activity": totals.mapValues { ($0 * 10).rounded() / 10 },
            "segments": segments.suffix(300).map { segment -> [String: Any] in
                [
                    "activity": segment.activity,
                    "start": Dates.iso(segment.start),
                    "end": Dates.iso(segment.end),
                    "minutes": (segment.end.timeIntervalSince(segment.start) / 6).rounded() / 10,
                    "confidence": confidence[min(max(segment.confidence, 0), 2)],
                ]
            },
        ]
        if let last = segments.last {
            result["current"] = ["activity": last.activity, "since": Dates.iso(last.start), "confidence": confidence[min(max(last.confidence, 0), 2)]]
        }
        return result
    }

    private static func name(_ activity: CMMotionActivity) -> String {
        if activity.automotive { return "driving" }
        if activity.cycling { return "cycling" }
        if activity.running { return "running" }
        if activity.walking { return "walking" }
        if activity.stationary { return "stationary" }
        return "unknown"
    }

    static func steps(_ params: [String: Any], interactive: Bool) async throws -> [String: Any] {
        try checkAccess(interactive: interactive)
        guard CMPedometer.isStepCountingAvailable() else {
            throw CommandError(code: "unavailable", message: "Step counting isn't available on this device.")
        }
        let end = try (params["end"] as? String).map { try Dates.parseOrThrow($0, field: "end").date } ?? Date()
        let start = try (params["start"] as? String).map { try Dates.parseOrThrow($0, field: "start").date } ?? Calendar.current.startOfDay(for: end)
        guard start < end else { throw CommandError.invalid("start must be before end.") }
        let pedometer = CMPedometer()
        let data: CMPedometerData = try await withCheckedThrowingContinuation { continuation in
            pedometer.queryPedometerData(from: start, to: min(end, Date())) { data, error in
                if let data { continuation.resume(returning: data) } else { continuation.resume(throwing: mapError(error ?? CommandError(code: "failed", message: "No pedometer data."))) }
            }
        }
        var result: [String: Any] = [
            "start": Dates.iso(start),
            "end": Dates.iso(min(end, Date())),
            "steps": data.numberOfSteps.intValue,
        ]
        if let distance = data.distance { result["distance_meters"] = distance.doubleValue.rounded() }
        if let floors = data.floorsAscended { result["floors_ascended"] = floors.intValue }
        if let floors = data.floorsDescended { result["floors_descended"] = floors.intValue }
        if let pace = data.averageActivePace { result["average_pace_seconds_per_km"] = (pace.doubleValue * 1000).rounded() }
        return result
    }
}

// MARK: - Device status

private enum DeviceStatus {
    static func current() async -> [String: Any] {
        let (battery, thermal, lowPower, location): ([String: Any], String, Bool, String) = await MainActor.run {
            let thermal: String
            switch ProcessInfo.processInfo.thermalState {
            case .nominal: thermal = "nominal"
            case .fair: thermal = "fair"
            case .serious: thermal = "serious"
            case .critical: thermal = "critical"
            @unknown default: thermal = "unknown"
            }
            let location: String
            switch CLLocationManager().authorizationStatus {
            case .authorizedAlways: location = "always"
            case .authorizedWhenInUse: location = "when_in_use"
            case .denied: location = "denied"
            case .restricted: location = "restricted"
            case .notDetermined: location = "not_determined"
            @unknown default: location = "unknown"
            }
            return (DeviceInfo.battery, thermal, ProcessInfo.processInfo.isLowPowerModeEnabled, location)
        }
        var result: [String: Any] = [
            "battery": battery,
            "low_power_mode": lowPower,
            "thermal_state": thermal,
            "network": await network(),
            "local_time": Dates.iso(Date()),
            "time_zone": TimeZone.current.identifier,
            "utc_offset": TimeZone.current.secondsFromGMT() / 3600,
            "locale": Locale.current.identifier,
            "system_version": await MainActor.run { UIDevice.current.systemVersion },
            "model": DeviceInfo.model,
            "app_version": DeviceInfo.appVersion,
            "uptime_hours": (ProcessInfo.processInfo.systemUptime / 360).rounded() / 10,
        ]
        let home = URL(fileURLWithPath: NSHomeDirectory())
        if let values = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeTotalCapacityKey]) {
            var storage: [String: Any] = [:]
            if let free = values.volumeAvailableCapacityForImportantUsage { storage["free_gb"] = (Double(free) / 1e8).rounded() / 10 }
            if let total = values.volumeTotalCapacity { storage["total_gb"] = (Double(total) / 1e8).rounded() / 10 }
            result["storage"] = storage
        }
        let notifications = await UNUserNotificationCenter.current().notificationSettings()
        var permissions: [String: Any] = CommandExecutor.features()
        permissions["location"] = ["enabled": AppSettings.sharingEnabled, "authorization": location]
        permissions["notifications"] = ["authorization": notifications.authorizationStatus == .authorized ? "authorized" : notifications.authorizationStatus == .denied ? "denied" : "not_determined"]
        result["features"] = permissions
        return result
    }

    private static func network() async -> [String: Any] {
        await withCheckedContinuation { continuation in
            let monitor = NWPathMonitor()
            let lock = NSLock()
            var finished = false
            let finish = { (value: [String: Any]) in
                lock.lock()
                defer { lock.unlock() }
                guard finished == false else { return }
                finished = true
                monitor.cancel()
                continuation.resume(returning: value)
            }
            monitor.pathUpdateHandler = { path in
                var interfaces: [String] = []
                if path.usesInterfaceType(.wifi) { interfaces.append("wifi") }
                if path.usesInterfaceType(.cellular) { interfaces.append("cellular") }
                if path.usesInterfaceType(.wiredEthernet) { interfaces.append("wired") }
                finish([
                    "connected": path.status == .satisfied,
                    "interfaces": interfaces,
                    "expensive": path.isExpensive,
                    "low_data_mode": path.isConstrained,
                ])
            }
            monitor.start(queue: DispatchQueue.global(qos: .userInitiated))
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) { finish(["connected": NSNull()]) }
        }
    }
}

// MARK: - Dates

enum Dates {
    struct Parsed {
        var date: Date
        var allDay: Bool
        var timeZone: TimeZone?
    }

    /// Accepts "YYYY-MM-DD" (all day), ISO 8601 with an offset, or a local "YYYY-MM-DDTHH:mm[:ss]".
    static func parse(_ text: String) -> Parsed? {
        let value = text.trimmingCharacters(in: .whitespaces)
        if value.count == 10, value.range(of: #"^\d{4}-\d{2}-\d{2}$"#, options: .regularExpression) != nil {
            let formatter = DateFormatter()
            formatter.calendar = Calendar(identifier: .gregorian)
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = .current
            formatter.dateFormat = "yyyy-MM-dd"
            return formatter.date(from: value).map { Parsed(date: $0, allDay: true, timeZone: .current) }
        }
        let iso = ISO8601DateFormatter()
        for options: ISO8601DateFormatter.Options in [[.withInternetDateTime], [.withInternetDateTime, .withFractionalSeconds]] {
            iso.formatOptions = options
            if let date = iso.date(from: value) { return Parsed(date: date, allDay: false, timeZone: nil) }
        }
        let local = DateFormatter()
        local.locale = Locale(identifier: "en_US_POSIX")
        local.timeZone = .current
        for format in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd'T'HH:mm:ss.SSS"] {
            local.dateFormat = format
            if let date = local.date(from: value) { return Parsed(date: date, allDay: false, timeZone: .current) }
        }
        return nil
    }

    static func parseOrThrow(_ text: String, field: String) throws -> Parsed {
        guard let parsed = parse(text) else {
            throw CommandError.invalid("\(field) “\(text)” isn't a date. Use YYYY-MM-DD or ISO 8601 like 2026-12-06T17:30:00+00:00.")
        }
        return parsed
    }

    static func iso(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = .current
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: date)
    }

    static func day(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    /// "today 17:30", "tomorrow", "Mon 8 Dec 09:00" for notification text.
    static func friendly(_ text: String) -> String? {
        guard let parsed = parse(text) else { return nil }
        let calendar = Calendar.current
        let dayText: String
        if calendar.isDateInToday(parsed.date) {
            dayText = "today"
        } else if calendar.isDateInTomorrow(parsed.date) {
            dayText = "tomorrow"
        } else {
            dayText = parsed.date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
        }
        return parsed.allDay ? dayText : "\(dayText) \(parsed.date.formatted(date: .omitted, time: .shortened))"
    }
}

/// Looks places up in Apple Maps for find_location, so an agent can arm a place trigger somewhere the owner
/// hasn't saved ("when I get to Chelmsford station"). Runs in the app or the notification extension.
enum LocationSearch {
    static func search(_ params: [String: Any]) async throws -> [String: Any] {
        let query = (params["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.isEmpty == false else { throw CommandError.invalid("query is required, e.g. \"Chelmsford train station\".") }
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = query
        request.resultTypes = [.pointOfInterest, .address]
        if let latitude = (params["latitude"] as? NSNumber)?.doubleValue, let longitude = (params["longitude"] as? NSNumber)?.doubleValue {
            // Where the user is: a hint that ranks nearby matches first, not a limit (a named town further away is still found).
            let center = CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
            if CLLocationCoordinate2DIsValid(center) {
                request.region = MKCoordinateRegion(center: center, latitudinalMeters: 50_000, longitudinalMeters: 50_000)
            }
        }
        let response: MKLocalSearch.Response
        do {
            response = try await MKLocalSearch(request: request).start()
        } catch let error as MKError where error.code == .placemarkNotFound {
            return ["results": [], "count": 0]
        } catch {
            throw CommandError(code: "failed", message: "Apple Maps search failed: \(error.localizedDescription)")
        }
        let results: [[String: Any]] = response.mapItems.prefix(8).compactMap { item in
            let coordinate = item.location.coordinate
            guard CLLocationCoordinate2DIsValid(coordinate) else { return nil }
            var result: [String: Any] = [
                "name": item.name ?? item.address?.shortAddress ?? query,
                "latitude": coordinate.latitude,
                "longitude": coordinate.longitude,
            ]
            if let address = item.address?.fullAddress ?? item.address?.shortAddress {
                result["address"] = address.components(separatedBy: .newlines).filter { $0.isEmpty == false }.joined(separator: ", ")
            }
            if let category = item.pointOfInterestCategory { result["category"] = describe(category) }
            return result
        }
        DiagnosticsLog.log("maps search: \(results.count) result(s)")
        return ["results": results, "count": results.count]
    }

    /// "MKPOICategoryPublicTransport" → "Public transport".
    private static func describe(_ category: MKPointOfInterestCategory) -> String {
        let name = category.rawValue.replacingOccurrences(of: "MKPOICategory", with: "")
        let words = name.replacingOccurrences(of: "([a-z])([A-Z])", with: "$1 $2", options: .regularExpression)
        return words.prefix(1).uppercased() + words.dropFirst().lowercased()
    }
}
