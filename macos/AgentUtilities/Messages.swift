import Foundation

struct Messages {
  static let commands = [
    "list_chats", "search_messages", "get_chat_messages", "get_message", "list_message_attachments",
    "get_unread_messages", "get_message_stats",
  ]
  static let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
    "Library/Messages/chat.db")
  let db: ReadDatabase

  private let joins = """
    FROM message m LEFT JOIN chat_message_join j ON j.message_id=m.ROWID
    LEFT JOIN chat c ON c.ROWID=j.chat_id LEFT JOIN handle h ON h.ROWID=m.handle_id
    """
  private let body = "coalesce(nullif(m.text,''),archive_text(m.attributedBody))"
  private let timestamp = "datetime(m.date/1000000000+978307200,'unixepoch')"
  private let group =
    "(SELECT count(*) FROM chat_handle_join members WHERE members.chat_id=c.ROWID)>1"
  private let attachments =
    "JOIN message_attachment_join ma ON ma.message_id=m.ROWID JOIN attachment a ON a.ROWID=ma.attachment_id"
  private let fileFields =
    "a.ROWID AS attachment_id,a.transfer_name AS filename,a.filename AS path,a.mime_type,a.total_bytes"

  private var fields: String {
    """
    m.ROWID AS id,m.guid,j.chat_id,c.display_name,m.service,m.is_from_me,m.is_read,
    h.id AS handle,\(body) AS text,strftime('%Y-%m-%dT%H:%M:%SZ',\(timestamp)) AS date,
    m.cache_has_attachments AS has_attachments,m.associated_message_guid,m.associated_message_type,
    m.thread_originator_guid
    """
  }

  func run(_ name: String, _ p: Object) throws -> Object {
    let limit = min(500, max(1, p["limit"] as? Int ?? 50))
    let offset = max(0, p["offset"] as? Int ?? 0)
    var filters: [String] = []
    var args: [Any] = []
    func add(_ sql: String, _ value: Any?) {
      if let value {
        filters.append(sql)
        args.append(value)
      }
    }
    func substring(_ column: String, _ value: String?) {
      add("instr(lower(\(column)),lower(?))>0", value)
    }
    func page(_ sql: String, key: String, reversed: Bool = false) throws -> Object {
      let rows = try db.rows(sql + " LIMIT ? OFFSET ?", args + [limit + 1, offset])
      let selected = Array(rows.prefix(limit))
      return [
        key: reversed ? Array(selected.reversed()) : selected,
        "next_offset": rows.count > limit ? (offset + limit) as Any : NSNull(),
      ]
    }
    var clause: String { filters.isEmpty ? "" : " WHERE " + filters.joined(separator: " AND ") }
    if let isGroup = p["is_group"] as? Bool { add("(\(group))=?", isGroup ? 1 : 0) }
    if name == "list_chats" {
      let handles =
        "(SELECT group_concat(ph.id, ', ') FROM chat_handle_join ch JOIN handle ph ON ph.ROWID=ch.handle_id WHERE ch.chat_id=c.ROWID)"
      substring(
        "coalesce(c.display_name,'')||' '||coalesce(c.chat_identifier,'')||' '||coalesce(\(handles),'')",
        p["query"] as? String)
      let sql = """
        SELECT c.ROWID AS chat_id,c.display_name,c.chat_identifier,c.service_name,\(handles) AS participants,
               count(m.ROWID) AS message_count,max(\(timestamp)) AS last_message_utc
        FROM chat c LEFT JOIN chat_message_join j ON j.chat_id=c.ROWID LEFT JOIN message m ON m.ROWID=j.message_id
        \(clause) GROUP BY c.ROWID ORDER BY max(m.date) DESC,c.ROWID
        """
      return try page(sql, key: "chats")
    }
    add("j.chat_id=?", p["chat_id"])
    substring("h.id", p["from"] as? String)
    add("m.service=?", p["service"])
    add("m.ROWID<?", p["before_id"])
    add("m.ROWID>?", p["after_id"])
    if let direction = p["direction"] as? String {
      add("m.is_from_me=?", direction == "sent" ? 1 : 0)
    }
    if let read = p["is_read"] as? Bool { add("m.is_read=?", read ? 1 : 0) }
    if let has = p["has_attachments"] as? Bool { add("m.cache_has_attachments=?", has ? 1 : 0) }
    for (key, op) in [("after", ">="), ("before", "<")] {
      if let raw = p[key] as? String {
        let iso = ISO8601DateFormatter()
        let full = raw.count == 10 ? raw + "T00:00:00Z" : raw
        let simple = iso.date(from: full)
        iso.formatOptions.insert(.withFractionalSeconds)
        guard let date = simple ?? iso.date(from: full),
          let ticks = Int64(exactly: (date.timeIntervalSinceReferenceDate * 1e9).rounded())
        else {
          throw AppFailure("Invalid date for \(key).")
        }
        add("m.date\(op)?", ticks)
      }
    }
    if name == "get_message" {
      guard let id = p["id"] as? Int,
        var row = try db.rows("SELECT \(fields) \(joins) WHERE m.ROWID=? LIMIT 1", [id]).first
      else { throw AppFailure("Message not found.") }
      row["attachments"] = try db.rows(
        "SELECT \(fileFields) FROM message m \(attachments) WHERE m.ROWID=?", [id])
      if let n = p["context"] as? Int, n > 0, let chat = row["chat_id"] as? Int64 {
        let base = "SELECT \(fields) \(joins) WHERE j.chat_id=? AND m.ROWID"
        let count = min(50, n)
        row["before"] = Array(
          try db.rows(base + "<? ORDER BY m.ROWID DESC LIMIT ?", [chat, id, count]).reversed())
        row["after"] = try db.rows(base + ">? ORDER BY m.ROWID LIMIT ?", [chat, id, count])
      }
      return ["message": row]
    }
    if name == "get_message_stats" {
      let groups = [
        "chat": "j.chat_id", "contact": "h.id", "service": "m.service", "day": "%Y-%m-%d",
        "month": "%Y-%m", "year": "%Y", "none": "'all'",
      ]
      let key = groups[p["group_by"] as? String ?? "chat"] ?? "j.chat_id"
      let expr = key.hasPrefix("%") ? "strftime('\(key)',\(timestamp),'localtime')" : key
      return try page(
        "SELECT \(expr) AS bucket,count(*) AS total,sum(m.is_from_me) AS sent,count(*)-sum(m.is_from_me) AS received \(joins) \(clause) GROUP BY bucket ORDER BY total DESC,bucket",
        key: "groups")
    }
    if name == "list_message_attachments" {
      substring("coalesce(a.transfer_name,a.filename)", p["filename"] as? String)
      if let type = p["type"] as? String { add("a.mime_type LIKE ?", type + "/%") }
      return try page(
        "SELECT m.ROWID AS message_id,j.chat_id,h.id AS handle,\(timestamp) AS date_utc,\(fileFields) \(joins) \(attachments) \(clause) ORDER BY m.date DESC,a.ROWID",
        key: "attachments")
    }
    if name == "get_unread_messages" { filters.append("m.is_from_me=0 AND m.is_read=0") }
    if let query = p["query"] as? String, !query.isEmpty {
      let terms =
        p["match"] as? String == "phrase"
        ? [query] : query.split(whereSeparator: \.isWhitespace).map(String.init)
      guard terms.count <= 64 else { throw AppFailure("Use at most 64 search terms.") }
      if !terms.isEmpty {
        let test = "instr(lower(\(body)),lower(?))>0"
        filters.append(
          "("
            + Array(repeating: test, count: terms.count).joined(
              separator: p["match"] as? String == "any_word" ? " OR " : " AND ") + ")")
        args.append(contentsOf: terms)
      }
    }
    let order = p["sort"] as? String == "oldest" ? "ASC" : "DESC"
    return try page(
      "SELECT \(fields) \(joins) \(clause) ORDER BY m.date \(order),m.ROWID \(order)",
      key: "messages", reversed: name == "get_chat_messages")
  }
}
