import Foundation
import os

/// Appends timestamped lines to Library/Logs/agent-utilities.log in the app group container (trimmed to
/// ~1 MB), shared by the app and its notification extension, so background behaviour can be inspected
/// later: Settings → Export Logs, or
/// `xcrun devicectl device copy from --domain-type appGroupDataContainer --domain-identifier group.bartoszbak.org.agent-utilities --source Library/Logs/agent-utilities.log`.
enum DiagnosticsLog {
    static let fileURL: URL = {
        let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)?.appending(path: "Library")
            ?? FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
        let directory = base.appending(path: "Logs")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appending(path: "agent-utilities.log")
    }()

    private static let queue = DispatchQueue(label: "bartoszbak.org.agent-utilities.diagnostics")
    private static let logger = Logger(subsystem: "bartoszbak.org.agent-utilities", category: "diagnostics")
    private static let maxBytes = 1_000_000

    static func log(_ message: String) {
        logger.info("\(message, privacy: .public)")
        let process: String
        if isMainApp {
            process = ""
        } else if Bundle.main.bundleIdentifier?.hasSuffix(".NotificationContent") == true {
            process = "[nce] "
        } else {
            process = "[nse] "
        }
        let line = "\(Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: true))) \(process)\(message)\n"
        queue.async {
            guard let data = line.data(using: .utf8) else { return }
            if let handle = try? FileHandle(forWritingTo: fileURL) {
                defer { try? handle.close() }
                let size = (try? handle.seekToEnd()) ?? 0
                if size > maxBytes {
                    trim()
                    try? data.append(to: fileURL)
                } else {
                    try? handle.write(contentsOf: data)
                }
            } else {
                try? data.write(to: fileURL)
            }
        }
    }

    /// The most memory this process has used. iOS ends a notification extension that passes about 24 MB.
    static var peakMemory: String {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return result == KERN_SUCCESS ? String(format: "%.1f MB", Double(info.ledger_phys_footprint_peak) / 1_048_576) : "unknown"
    }

    static func clear() {
        queue.async { try? FileManager.default.removeItem(at: fileURL) }
    }

    private static func trim() {
        guard let data = try? Data(contentsOf: fileURL) else { return }
        try? data.suffix(maxBytes / 2).write(to: fileURL)
    }
}

private extension Data {
    func append(to url: URL) throws {
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: self)
    }
}
