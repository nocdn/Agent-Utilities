import Foundation
import SQLite3

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// A read-only SQLite connection. No caller-supplied SQL crosses the device protocol.
final class ReadDatabase {
  private let db: OpaquePointer

  init(url: URL) throws {
    var handle: OpaquePointer?
    guard sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let handle
    else {
      sqlite3_close(handle)
      throw AppFailure(
        "Can't open \(url.lastPathComponent): Agent Utilities on the Mac needs Full Disk Access (System Settings → Privacy & Security).",
        code: "permission_needed")
    }
    db = handle
    sqlite3_busy_timeout(db, 1500)
    sqlite3_create_function_v2(
      db, "archive_text", 1, SQLITE_UTF8 | SQLITE_DETERMINISTIC, nil,
      { ctx, _, args in
        guard let value = args?[0], let bytes = sqlite3_value_blob(value) else {
          sqlite3_result_null(ctx)
          return
        }
        let data = Data(
          bytesNoCopy: UnsafeMutableRawPointer(mutating: bytes),
          count: Int(sqlite3_value_bytes(value)), deallocator: .none)
        if let text = ReadDatabase.archivedText(data) {
          sqlite3_result_text(ctx, text, -1, transient)
        } else {
          sqlite3_result_null(ctx)
        }
      }, nil, nil, nil)
    // match(text, needle, mode): 0 contains (ignoring case and accents), 1 contains (exact case),
    // 2 regular expression ignoring case, 3 regular expression with exact case.
    sqlite3_create_function_v2(
      db, "au_match", 3, SQLITE_UTF8 | SQLITE_DETERMINISTIC, nil,
      { ctx, _, args in
        guard let args, let raw = sqlite3_value_text(args[0]),
          let rawNeedle = sqlite3_value_text(args[1])
        else {
          sqlite3_result_int(ctx, 0)
          return
        }
        let text = String(cString: raw)
        let needle = String(cString: rawNeedle)
        let mode = sqlite3_value_int(args[2])
        sqlite3_result_int(ctx, TextMatch.matches(text, needle, mode: Int(mode)) ? 1 : 0)
      }, nil, nil, nil)
  }

  /// Column names of a table, so queries can adapt to the schema of this macOS version.
  func columns(_ table: String) -> Set<String> {
    Set(
      ((try? rows("SELECT name FROM pragma_table_info(?)", [table])) ?? []).compactMap {
        $0["name"] as? String
      })
  }

  deinit { sqlite3_close(db) }

  // NSString's typedstream payload starts with a length-prefixed UTF-8 string.
  static func archivedText(_ data: Data) -> String? {
    guard let marker = data.range(of: Data([1, 43])), marker.upperBound < data.count else {
      return nil
    }
    var start = marker.upperBound
    let tag = Int(data[start])
    start += 1
    var size = tag
    if tag == 0x81 || tag == 0x82 {
      let width = tag == 0x81 ? 2 : 4
      guard start + width <= data.count else { return nil }
      size = 0
      for offset in 0..<width { size |= Int(data[start + offset]) << (8 * offset) }
      start += width
    }
    guard size <= data.count - start else { return nil }
    return String(data: data[start..<start + size], encoding: .utf8)
  }

  func rows(_ sql: String, _ args: [Any] = []) throws -> [Object] {
    var stmt: OpaquePointer?
    defer { sqlite3_finalize(stmt) }
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw error }
    for (i, value) in args.enumerated() {
      let index = Int32(i + 1)
      if let value = value as? String {
        sqlite3_bind_text(stmt, index, value, -1, transient)
      } else if let value = value as? NSNumber {
        sqlite3_bind_int64(stmt, index, value.int64Value)
      } else {
        throw AppFailure("Invalid query argument.")
      }
    }
    var result: [Object] = []
    while true {
      switch sqlite3_step(stmt) {
      case SQLITE_DONE: return result
      case SQLITE_ROW:
        var row: Object = [:]
        for column in 0..<sqlite3_column_count(stmt) {
          let name = String(cString: sqlite3_column_name(stmt, column))
          switch sqlite3_column_type(stmt, column) {
          case SQLITE_TEXT: row[name] = String(cString: sqlite3_column_text(stmt, column))
          case SQLITE_INTEGER: row[name] = sqlite3_column_int64(stmt, column)
          case SQLITE_FLOAT: row[name] = sqlite3_column_double(stmt, column)
          default: row[name] = NSNull()
          }
        }
        result.append(row)
      default: throw error
      }
    }
  }

  private var error: AppFailure { AppFailure(String(cString: sqlite3_errmsg(db))) }
}

/// Text matching shared by Messages (inside SQLite) and Notes.
enum TextMatch {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var expressions: [String: NSRegularExpression] = [:]

  static func matches(_ text: String, _ needle: String, mode: Int) -> Bool {
    switch mode {
    case 0:
      return text.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    case 1: return text.contains(needle)
    default:
      guard let expression = regex(needle, ignoringCase: mode == 2) else { return false }
      return expression.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }
  }

  static func regex(_ pattern: String, ignoringCase: Bool) -> NSRegularExpression? {
    let key = (ignoringCase ? "i:" : "c:") + pattern
    return lock.withLock {
      if let cached = expressions[key] { return cached }
      let made = try? NSRegularExpression(
        pattern: pattern, options: ignoringCase ? [.caseInsensitive] : [])
      if expressions.count > 64 { expressions.removeAll() }
      expressions[key] = made
      return made
    }
  }

  /// Splits a query into words, keeping "quoted phrases" together.
  static func terms(_ query: String) -> [String] {
    var result: [String] = []
    var current = ""
    var quoted = false
    for ch in query {
      if ch == "\"" || ch == "“" || ch == "”" {
        if !current.isEmpty { result.append(current) }
        current = ""
        quoted.toggle()
      } else if ch.isWhitespace && !quoted {
        if !current.isEmpty { result.append(current) }
        current = ""
      } else {
        current.append(ch)
      }
    }
    if !current.isEmpty { result.append(current) }
    return result
  }
}
