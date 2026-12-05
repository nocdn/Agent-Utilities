import Foundation

enum NotesBackup {
  // Invoked locally through the one-time backupDestination launch setting.
  // The remote command dispatcher does not expose filesystem copies.
  static func run(destination: URL) throws {
    let fm = FileManager.default
    let source = fm.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/Group Containers/group.com.apple.notes")
    let stage = destination.appendingPathComponent(".partial-" + UUID().uuidString)
    let copy = stage.appendingPathComponent("group.com.apple.notes")
    try fm.createDirectory(
      at: stage, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    defer { try? fm.removeItem(at: stage) }

    // Compare before/after inventories to detect changes during the copy, including WAL files.
    func inventory(_ directory: URL) throws -> [String: String] {
      let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
      var failure: Error?
      guard
        let walk = fm.enumerator(
          at: directory, includingPropertiesForKeys: keys,
          errorHandler: { _, error in
            failure = error
            return false
          })
      else { throw AppFailure("Cannot enumerate the Notes store.") }
      var files: [String: String] = [:]
      for case let file as URL in walk {
        let info = try file.resourceValues(forKeys: Set(keys))
        if info.isRegularFile == true {
          files[String(file.path.dropFirst(directory.path.count))] =
            "\(info.fileSize ?? -1)/\(info.contentModificationDate?.timeIntervalSinceReferenceDate ?? 0)"
        }
      }
      if let failure { throw failure }
      return files
    }
    let before = try inventory(source)
    guard before["/NoteStore.sqlite"] != nil else {
      throw AppFailure("Cannot read NoteStore.sqlite. Grant Full Disk Access to Agent Utilities.")
    }
    try fm.copyItem(at: source, to: copy)
    guard try inventory(source) == before, try inventory(copy).keys.sorted() == before.keys.sorted()
    else {
      throw AppFailure("Notes changed during the backup. Close Notes and retry.")
    }
    let database = try ReadDatabase(url: copy.appendingPathComponent("NoteStore.sqlite"))
    guard
      let check = try database.rows("PRAGMA integrity_check").first?["integrity_check"] as? String,
      check == "ok"
    else {
      throw AppFailure("The copied Notes database failed its integrity check.")
    }
    try fm.moveItem(at: copy, to: destination.appendingPathComponent("group.com.apple.notes"))
  }
}
