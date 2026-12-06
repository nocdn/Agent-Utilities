import Foundation

/// Read-only access to the Messages history in ~/Library/Messages/chat.db (needs Full Disk Access).
/// Handles are resolved to contact names when Contacts access is granted.
struct Messages {
  static let commands = [
    "list_chats", "search_messages", "get_chat_messages", "get_message", "list_message_attachments",
    "get_unread_messages", "get_message_stats",
  ]
  static let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
    "Library/Messages/chat.db")

  let db: ReadDatabase
  private let book = ContactBook.shared
  private let messageColumns: Set<String>
  private let attachmentColumns: Set<String>

  init(db: ReadDatabase) {
    self.db = db
    messageColumns = db.columns("message")
    attachmentColumns = db.columns("attachment")
  }

  // MARK: SQL building blocks

  private let text = "coalesce(nullif(m.text,''),archive_text(m.attributedBody))"
  private let base = """
    FROM message m JOIN chat_message_join j ON j.message_id=m.ROWID
    LEFT JOIN handle h ON h.ROWID=m.handle_id
    """
  private let notReaction = "NOT (coalesce(m.associated_message_type,0) BETWEEN 2000 AND 3999)"
  private let isGroup = "(SELECT count(*) FROM chat_handle_join x WHERE x.chat_id=j.chat_id)>1"
  private let localTime = "datetime(m.date/1000000000+978307200,'unixepoch','localtime')"

  private func column(_ name: String, _ columns: Set<String>, _ alias: String) -> String {
    columns.contains(name) ? "\(alias).\(name)" : "NULL"
  }

  private var fields: String {
    let m = { (name: String) in column(name, messageColumns, "m") }
    return """
      m.ROWID AS id,m.guid,j.chat_id,m.is_from_me,m.is_read,m.service,h.id AS handle,\(text) AS text,
      m.date AS date_raw,m.date_read AS read_raw,m.date_delivered AS delivered_raw,
      m.cache_has_attachments AS has_attachments,m.associated_message_type AS reaction_type,
      m.associated_message_guid AS reaction_target,\(m("associated_message_emoji")) AS reaction_emoji,
      m.item_type,m.group_title,m.subject,\(m("thread_originator_guid")) AS reply_to,
      \(m("date_edited")) AS edited_raw,\(m("date_retracted")) AS retracted_raw,
      \(m("expressive_send_style_id")) AS effect,\(m("balloon_bundle_id")) AS app,
      \(m("is_audio_message")) AS is_audio
      """
  }

  private func mimeClause(_ type: String) -> String? {
    let document =
      "(a.mime_type LIKE 'application/%' OR a.mime_type LIKE 'text/%') AND a.mime_type NOT IN ('application/octet-stream')"
    switch type {
    case "image", "video", "audio": return "a.mime_type LIKE '\(type)/%'"
    case "document": return document
    case "other":
      return
        "NOT (coalesce(a.mime_type,'') LIKE 'image/%' OR coalesce(a.mime_type,'') LIKE 'video/%' OR coalesce(a.mime_type,'') LIKE 'audio/%' OR (\(document)))"
    default: return nil
    }
  }

  // MARK: Entry point

  func run(_ name: String, _ raw: Object) throws -> Object {
    let p = Params(raw)
    switch name {
    case "list_chats": return try listChats(p)
    case "search_messages": return try search(p)
    case "get_chat_messages": return try transcript(p)
    case "get_message": return try message(p)
    case "list_message_attachments": return try attachments(p)
    case "get_unread_messages": return try unread(p)
    case "get_message_stats": return try stats(p)
    default: throw AppFailure("Unknown Messages tool \(name).", code: "unknown_command")
    }
  }

  // MARK: Conversations

  private struct Chat {
    var id: Int64
    var guid: String
    var displayName: String
    var identifier: String
    var service: String
    var participants: [String] = []
    var messageCount: Int64 = 0
    var unread: Int64 = 0
    var last: Int64 = 0

    var isGroup: Bool { participants.count > 1 }
  }

  private func loadChats(ids: [Int64]? = nil) throws -> [Chat] {
    let only = ids.map { "WHERE c.ROWID IN (\($0.map(String.init).joined(separator: ",")))" } ?? ""
    var chats: [Int64: Chat] = [:]
    for r in try db.rows(
      """
      SELECT c.ROWID AS id,c.guid,coalesce(c.display_name,'') AS display_name,coalesce(c.chat_identifier,'') AS identifier,
        coalesce(c.service_name,'') AS service,count(m.ROWID) AS messages,
        sum(CASE WHEN m.is_from_me=0 AND m.is_read=0 AND coalesce(m.item_type,0)=0 AND \(notReaction) THEN 1 ELSE 0 END) AS unread,
        coalesce(max(m.date),0) AS last
      FROM chat c LEFT JOIN chat_message_join j ON j.chat_id=c.ROWID LEFT JOIN message m ON m.ROWID=j.message_id
      \(only) GROUP BY c.ROWID
      """)
    {
      guard let id = r["id"] as? Int64 else { continue }
      chats[id] = Chat(
        id: id, guid: r["guid"] as? String ?? "", displayName: r["display_name"] as? String ?? "",
        identifier: r["identifier"] as? String ?? "", service: r["service"] as? String ?? "",
        messageCount: r["messages"] as? Int64 ?? 0, unread: r["unread"] as? Int64 ?? 0,
        last: r["last"] as? Int64 ?? 0)
    }
    let onlyMembers =
      ids.map { "WHERE ch.chat_id IN (\($0.map(String.init).joined(separator: ",")))" } ?? ""
    for r in try db.rows(
      "SELECT ch.chat_id,h.id AS handle FROM chat_handle_join ch JOIN handle h ON h.ROWID=ch.handle_id \(onlyMembers) ORDER BY ch.chat_id,h.ROWID"
    ) {
      if let id = r["chat_id"] as? Int64, let handle = r["handle"] as? String {
        chats[id]?.participants.append(handle)
      }
    }
    return chats.values.sorted { ($0.last, $0.id) > ($1.last, $1.id) }
  }

  private func name(of chat: Chat) -> String {
    if !chat.displayName.isEmpty { return chat.displayName }
    let people = chat.participants.map { book.name($0) ?? $0 }
    if !people.isEmpty { return people.joined(separator: ", ") }
    return chat.identifier
  }

  private func describe(_ chat: Chat) -> Object {
    var o: Object = [
      "chat_id": chat.id, "name": name(of: chat), "is_group": chat.isGroup,
      "service": chat.service, "message_count": chat.messageCount, "unread_count": chat.unread,
      "participants": chat.participants.map { handle -> Object in
        var person: Object = ["handle": handle]
        if let name = book.name(handle) { person["name"] = name }
        return person
      },
    ]
    if !chat.displayName.isEmpty { o["group_name"] = chat.displayName }
    if chat.last > 0 { o["last_activity"] = Dates.string(apple: chat.last) }
    return o
  }

  private func chatMatches(_ chat: Chat, _ query: String) -> Bool {
    let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
    if chat.displayName.range(of: query, options: options) != nil { return true }
    if chat.identifier.range(of: query, options: options) != nil { return true }
    return chat.participants.contains { book.handle($0, matches: query) }
  }

  /// The conversation named by chat_id, or by `chat` (a name, participant name, phone or email).
  private func chatID(_ p: Params, required: Bool = false) throws -> Int64? {
    if let id = p.int("chat_id") { return Int64(id) }
    guard let query = p.string("chat") else {
      if required { throw AppFailure("Pass chat_id or chat.", code: "invalid") }
      return nil
    }
    let chats = try loadChats().filter { $0.messageCount > 0 }
    let options: String.CompareOptions = [.caseInsensitive, .diacriticInsensitive]
    if let exact = chats.first(where: {
      name(of: $0).compare(query, options: options) == .orderedSame
    }) {
      return exact.id
    }
    // Most recent first. A group whose own name matches wins; otherwise the one-to-one conversation
    // with the person, then any group they're in.
    let matching = chats.filter { chatMatches($0, query) }
    if let named = matching.first(where: {
      $0.displayName.range(of: query, options: options) != nil
    }) {
      return named.id
    }
    guard let chat = matching.first(where: { !$0.isGroup }) ?? matching.first else {
      throw AppFailure(
        "No conversation matches “\(query)”. Use list_chats to find it.", code: "not_found")
    }
    return chat.id
  }

  private func listChats(_ p: Params) throws -> Object {
    var chats = try loadChats()
    if p.bool("include_empty") != true { chats = chats.filter { $0.messageCount > 0 } }
    if let query = p.string("query") { chats = chats.filter { chatMatches($0, query) } }
    if let service = p.string("service"), service.lowercased() != "any" {
      chats = chats.filter { $0.service.caseInsensitiveCompare(service) == .orderedSame }
    }
    if let group = p.bool("is_group") { chats = chats.filter { $0.isGroup == group } }
    if p.bool("unread_only") == true { chats = chats.filter { $0.unread > 0 } }
    if let after = try p.date("active_after") {
      chats = chats.filter { $0.last >= Dates.apple(after) }
    }
    if let before = try p.date("active_before") {
      chats = chats.filter { $0.last < Dates.apple(before) }
    }
    let (limit, offset) = p.page(30, max: 500)
    let page = Array(chats.dropFirst(offset).prefix(limit))
    var out: [Object] = []
    for chat in page {
      var o = describe(chat)
      if let last = try db.rows(
        "SELECT \(fields) \(base) WHERE j.chat_id=? AND coalesce(m.item_type,0)=0 AND \(notReaction) ORDER BY m.date DESC,m.ROWID DESC LIMIT 1",
        [chat.id]
      ).first {
        var preview = format(last, chatName: nil)
        preview.removeValue(forKey: "chat_id")
        if let text = preview["text"] as? String, text.count > 200 {
          preview["text"] = String(text.prefix(200)) + "…"
        }
        o["last_message"] = preview
      }
      out.append(o)
    }
    return [
      "chats": out, "total": chats.count,
      "next_offset": offset + limit < chats.count ? offset + limit as Any : NSNull(),
    ]
  }

  // MARK: Filters

  private struct Query {
    var clauses: [String] = []
    var args: [Any] = []
    var sql: String { clauses.isEmpty ? "" : "WHERE " + clauses.joined(separator: " AND ") }
    mutating func add(_ clause: String, _ values: Any...) {
      clauses.append(clause)
      args.append(contentsOf: values)
    }
  }

  private func handleIDs(matching query: String) throws -> [Int64] {
    try db.rows("SELECT ROWID,id FROM handle").compactMap { r in
      guard let id = r["ROWID"] as? Int64, let handle = r["id"] as? String,
        book.handle(handle, matches: query)
      else { return nil }
      return id
    }
  }

  private func filters(_ p: Params, text query: Bool = false) throws -> Query {
    var q = Query()
    if let chat = try chatID(p) { q.add("j.chat_id=?", chat) }
    if let from = p.string("from") {
      if ["me", "myself", "i"].contains(from.lowercased()) {
        q.add("m.is_from_me=1")
      } else {
        let ids = try handleIDs(matching: from)
        guard !ids.isEmpty else {
          throw AppFailure(
            "No contact, phone number or email in Messages matches “\(from)”.", code: "not_found")
        }
        q.add("m.is_from_me=0 AND m.handle_id IN (\(ids.map(String.init).joined(separator: ",")))")
      }
    }
    switch p.string("direction") {
    case "sent": q.add("m.is_from_me=1")
    case "received": q.add("m.is_from_me=0")
    default: break
    }
    if let service = p.string("service"), service.lowercased() != "any" {
      q.add("lower(m.service)=lower(?)", service)
    }
    if let group = p.bool("is_group") { q.add("(\(isGroup))=?", group ? 1 : 0) }
    if let read = p.bool("is_read") { q.add("m.is_from_me=0 AND m.is_read=?", read ? 1 : 0) }
    if let has = p.bool("has_attachments") { q.add("m.cache_has_attachments=?", has ? 1 : 0) }
    if let type = p.string("attachment_type"), let clause = mimeClause(type) {
      q.add(
        "EXISTS(SELECT 1 FROM message_attachment_join ma JOIN attachment a ON a.ROWID=ma.attachment_id WHERE ma.message_id=m.ROWID AND \(clause))"
      )
    }
    if let after = try p.date("after") ?? p.date("since") { q.add("m.date>=?", Dates.apple(after)) }
    if let before = try p.date("before") { q.add("m.date<?", Dates.apple(before)) }
    if p.bool("include_reactions") != true { q.add(notReaction) }
    if p.bool("include_system") != true { q.add("coalesce(m.item_type,0)=0") }
    if query, let search = p.string("query") {
      let sensitive = p.bool("case_sensitive") == true
      let match = p.string("match") ?? "all_words"
      if match == "regex" {
        guard TextMatch.regex(search, ignoringCase: !sensitive) != nil else {
          throw AppFailure("Invalid regular expression.", code: "invalid")
        }
        q.add("au_match(\(text),?,?)", search, sensitive ? 3 : 2)
      } else {
        let terms = match == "phrase" ? [search] : TextMatch.terms(search)
        guard terms.count <= 32 else {
          throw AppFailure("Use at most 32 search terms.", code: "invalid")
        }
        if !terms.isEmpty {
          let one = "au_match(\(text),?,\(sensitive ? 1 : 0))"
          q.clauses.append(
            "("
              + Array(repeating: one, count: terms.count).joined(
                separator: match == "any_word" ? " OR " : " AND ") + ")")
          q.args.append(contentsOf: terms)
        }
      }
    }
    return q
  }

  // MARK: Formatting

  private static let reactionNames = [
    "loved", "liked", "disliked", "laughed", "emphasized", "questioned", "reacted", "sticker",
  ]

  /// Attachments, reactions and chat names for a page of messages, then the final JSON objects.
  private func decorate(_ rows: [Object]) throws -> [Object] {
    let ids = rows.compactMap { $0["id"] as? Int64 }
    guard !ids.isEmpty else { return [] }
    var files: [Int64: [Object]] = [:]
    let withFiles = rows.filter { ($0["has_attachments"] as? Int64 ?? 0) != 0 }.compactMap {
      $0["id"] as? Int64
    }
    if !withFiles.isEmpty {
      for r in try db.rows(
        "SELECT ma.message_id,\(attachmentFields) FROM message_attachment_join ma JOIN attachment a ON a.ROWID=ma.attachment_id WHERE ma.message_id IN (\(withFiles.map(String.init).joined(separator: ","))) ORDER BY a.ROWID"
      ) {
        if let id = r["message_id"] as? Int64 { files[id, default: []].append(attachment(r)) }
      }
    }
    let reactions = try self.reactions(for: rows.compactMap { $0["guid"] as? String })
    let chatIDs = Array(Set(rows.compactMap { $0["chat_id"] as? Int64 }))
    var names: [Int64: String] = [:]
    for chat in try loadChats(ids: chatIDs) { names[chat.id] = name(of: chat) }
    return rows.map { r in
      var o = format(r, chatName: (r["chat_id"] as? Int64).flatMap { names[$0] })
      if let id = r["id"] as? Int64, let list = files[id] { o["attachments"] = list }
      if let guid = r["guid"] as? String, let list = reactions[guid], !list.isEmpty {
        o["reactions"] = list
      }
      return o
    }
  }

  private func format(_ r: Object, chatName: String?) -> Object {
    var o: Object = ["id": r["id"] as Any, "chat_id": r["chat_id"] as Any]
    if let chatName { o["chat"] = chatName }
    if let date = r["date_raw"] as? Int64 { o["date"] = Dates.string(apple: date) }
    let mine = (r["is_from_me"] as? Int64 ?? 0) != 0
    o["is_from_me"] = mine
    if mine {
      o["from"] = "me"
    } else {
      let handle = r["handle"] as? String
      o["from"] = book.name(handle) ?? handle ?? "unknown"
      if let handle { o["from_handle"] = handle }
      o["is_read"] = (r["is_read"] as? Int64 ?? 0) != 0
    }
    if let text = r["text"] as? String {
      o["text"] = text.replacingOccurrences(of: "\u{FFFC}", with: "").trimmingCharacters(
        in: .whitespacesAndNewlines)
    }
    if let subject = r["subject"] as? String, !subject.isEmpty { o["subject"] = subject }
    if let service = r["service"] as? String { o["service"] = service }
    if let read = r["read_raw"] as? Int64, read > 0 { o["read_at"] = Dates.string(apple: read) }
    if let delivered = r["delivered_raw"] as? Int64, delivered > 0, mine {
      o["delivered_at"] = Dates.string(apple: delivered)
    }
    if let edited = r["edited_raw"] as? Int64, edited > 0 {
      o["edited_at"] = Dates.string(apple: edited)
    }
    if let retracted = r["retracted_raw"] as? Int64, retracted > 0 {
      o["unsent_at"] = Dates.string(apple: retracted)
    }
    if let reply = r["reply_to"] as? String, !reply.isEmpty { o["reply_to_guid"] = reply }
    if let effect = r["effect"] as? String, !effect.isEmpty {
      o["effect"] = effect.components(separatedBy: ".").last ?? effect
    }
    if (r["is_audio"] as? Int64 ?? 0) != 0 { o["kind"] = "voice message" }
    if let app = r["app"] as? String, !app.isEmpty {
      o["kind"] =
        app.contains("URLBalloonProvider")
        ? "link preview" : "app message (\(app.components(separatedBy: ":").last ?? app))"
    }
    if let type = r["reaction_type"] as? Int64, (2000...3999).contains(type) {
      let index = Int(type % 1000)
      let name = index < Self.reactionNames.count ? Self.reactionNames[index] : "reacted"
      o["reaction"] = (type >= 3000 ? "removed " : "") + name
      if let emoji = r["reaction_emoji"] as? String { o["reaction_emoji"] = emoji }
      if let target = r["reaction_target"] as? String {
        o["reaction_to_guid"] = Self.target(target)
      }
    }
    if let item = r["item_type"] as? Int64, item != 0 {
      switch item {
      case 1: o["event"] = "participants changed"
      case 2:
        o["event"] =
          "conversation renamed" + ((r["group_title"] as? String).map { " to “\($0)”" } ?? "")
      case 3: o["event"] = "left the conversation or changed its photo"
      default: o["event"] = "conversation event \(item)"
      }
    }
    o["guid"] = r["guid"]
    return o
  }

  private static func target(_ guid: String) -> String {
    if let slash = guid.firstIndex(of: "/") { return String(guid[guid.index(after: slash)...]) }
    if guid.hasPrefix("bp:") { return String(guid.dropFirst(3)) }
    return guid
  }

  private func reactions(for guids: [String]) throws -> [String: [Object]] {
    guard !guids.isEmpty else { return [:] }
    var variants: [Any] = []
    for guid in guids {
      variants.append(
        contentsOf: ["p:0/\(guid)", "p:1/\(guid)", "p:2/\(guid)", "bp:\(guid)"] as [Any])
    }
    var state: [String: [String: Object]] = [:]
    for chunk in stride(from: 0, to: variants.count, by: 4000) {
      let part = Array(variants[chunk..<min(chunk + 4000, variants.count)])
      let emoji = column("associated_message_emoji", messageColumns, "m")
      for r in try db.rows(
        """
        SELECT m.associated_message_guid AS target,m.associated_message_type AS type,\(emoji) AS emoji,
          m.is_from_me,h.id AS handle FROM message m LEFT JOIN handle h ON h.ROWID=m.handle_id
        WHERE m.associated_message_type BETWEEN 2000 AND 3999
          AND m.associated_message_guid IN (\(Array(repeating: "?", count: part.count).joined(separator: ",")))
        ORDER BY m.date
        """, part)
      {
        guard let raw = r["target"] as? String, let type = r["type"] as? Int64 else { continue }
        let target = Self.target(raw)
        let mine = (r["is_from_me"] as? Int64 ?? 0) != 0
        let who =
          mine ? "me" : (book.name(r["handle"] as? String) ?? r["handle"] as? String ?? "unknown")
        let index = Int(type % 1000)
        let key = "\(who)|\(index)|\(r["emoji"] as? String ?? "")"
        if type >= 3000 {
          state[target]?.removeValue(forKey: key)
        } else {
          var entry: Object = [
            "reaction": index < Self.reactionNames.count ? Self.reactionNames[index] : "reacted",
            "from": who,
          ]
          if let emoji = r["emoji"] as? String { entry["emoji"] = emoji }
          state[target, default: [:]][key] = entry
        }
      }
    }
    return state.mapValues { Array($0.values) }
  }

  private var attachmentFields: String {
    let a = { (name: String) in column(name, attachmentColumns, "a") }
    return """
      a.ROWID AS attachment_id,a.transfer_name AS name,a.filename AS path,a.mime_type,a.uti,a.total_bytes,
      \(a("is_sticker")) AS is_sticker,\(a("hide_attachment")) AS hidden
      """
  }

  private func attachment(_ r: Object) -> Object {
    var o: Object = ["attachment_id": r["attachment_id"] as Any]
    if let name = r["name"] as? String { o["name"] = name }
    if let mime = r["mime_type"] as? String { o["mime_type"] = mime }
    if let uti = r["uti"] as? String { o["uti"] = uti }
    if let size = r["total_bytes"] as? Int64 { o["size_bytes"] = size }
    if let path = r["path"] as? String {
      let full = (path as NSString).expandingTildeInPath
      o["path"] = full
      o["downloaded"] = FileManager.default.fileExists(atPath: full)
    }
    if (r["is_sticker"] as? Int64 ?? 0) != 0 { o["is_sticker"] = true }
    return o
  }

  // MARK: Messages

  private func search(_ p: Params) throws -> Object {
    let q = try filters(p, text: true)
    let (limit, offset) = p.page(50, max: 1000)
    let order = p.string("sort") == "oldest" ? "ASC" : "DESC"
    let rows = try db.rows(
      "SELECT \(fields) \(base) \(q.sql) ORDER BY m.date \(order),m.ROWID \(order) LIMIT ? OFFSET ?",
      q.args + [limit + 1, offset])
    var messages = try decorate(Array(rows.prefix(limit)))
    let context = min(20, max(0, p.int("context") ?? 0))
    if context > 0 {
      messages = try messages.map { message in
        var m = message
        let (before, after) = try neighbors(of: message, count: context, p)
        m["context_before"] = before
        m["context_after"] = after
        return m
      }
    }
    return [
      "messages": messages, "count": messages.count,
      "next_offset": rows.count > limit ? offset + limit as Any : NSNull(),
    ]
  }

  private func neighbors(of message: Object, count: Int, _ p: Params) throws -> ([Object], [Object])
  {
    guard let chat = message["chat_id"] as? Int64, let id = message["id"] as? Int64,
      let anchor = try db.rows("SELECT date FROM message WHERE ROWID=?", [id]).first?["date"]
        as? Int64
    else { return ([], []) }
    let extra = p.bool("include_reactions") == true ? "" : " AND \(notReaction)"
    let before = try db.rows(
      "SELECT \(fields) \(base) WHERE j.chat_id=? AND (m.date<? OR (m.date=? AND m.ROWID<?))\(extra) ORDER BY m.date DESC,m.ROWID DESC LIMIT ?",
      [chat, anchor, anchor, id, count])
    let after = try db.rows(
      "SELECT \(fields) \(base) WHERE j.chat_id=? AND (m.date>? OR (m.date=? AND m.ROWID>?))\(extra) ORDER BY m.date,m.ROWID LIMIT ?",
      [chat, anchor, anchor, id, count])
    return (try decorate(Array(before.reversed())), try decorate(after))
  }

  private func transcript(_ p: Params) throws -> Object {
    guard let chat = try chatID(p, required: true) else { return [:] }
    var q = try filters(
      Params(p.raw.filter { !["chat", "chat_id", "before", "after"].contains($0.key) }))
    q.add("j.chat_id=?", chat)
    let limit = p.page(50, max: 1000).limit
    func anchor(_ id: Int) throws -> Int64 {
      guard
        let date = try db.rows("SELECT date FROM message WHERE ROWID=?", [id]).first?["date"]
          as? Int64
      else {
        throw AppFailure("Message \(id) not found.", code: "not_found")
      }
      return date
    }
    var rows: [Object]
    var older = false
    var newer = false
    if let around = p.int("around_id") {
      let date = try anchor(around)
      let half = limit / 2
      var b = q
      b.add("(m.date<? OR (m.date=? AND m.ROWID<?))", date, date, around)
      var a = q
      a.add("(m.date>? OR (m.date=? AND m.ROWID>=?))", date, date, around)
      let before = try db.rows(
        "SELECT \(fields) \(base) \(b.sql) ORDER BY m.date DESC,m.ROWID DESC LIMIT ?",
        b.args + [half + 1])
      let after = try db.rows(
        "SELECT \(fields) \(base) \(a.sql) ORDER BY m.date,m.ROWID LIMIT ?",
        a.args + [limit - half + 1])
      older = before.count > half
      newer = after.count > limit - half
      rows = Array(before.prefix(half).reversed()) + Array(after.prefix(limit - half))
    } else {
      if let before = try p.date("before") { q.add("m.date<?", Dates.apple(before)) }
      if let after = try p.date("after") { q.add("m.date>=?", Dates.apple(after)) }
      if let id = p.int("before_id") {
        let date = try anchor(id)
        q.add("(m.date<? OR (m.date=? AND m.ROWID<?))", date, date, id)
      }
      if let id = p.int("after_id") {
        let date = try anchor(id)
        q.add("(m.date>? OR (m.date=? AND m.ROWID>?))", date, date, id)
      }
      let forward =
        (p.raw["after"] != nil || p.raw["after_id"] != nil) && p.raw["before"] == nil
        && p.raw["before_id"] == nil
      let order = forward ? "ASC" : "DESC"
      let fetched = try db.rows(
        "SELECT \(fields) \(base) \(q.sql) ORDER BY m.date \(order),m.ROWID \(order) LIMIT ?",
        q.args + [limit + 1])
      rows = Array(fetched.prefix(limit))
      if forward {
        newer = fetched.count > limit
      } else {
        older = fetched.count > limit
        rows.reverse()
      }
    }
    let info = try loadChats(ids: [chat]).first
    return [
      "chat": info.map(describe) ?? ["chat_id": chat],
      "messages": try decorate(rows),
      "has_older": older, "has_newer": newer,
      "hint":
        "Page back with before_id = the first message's id, forward with after_id = the last one's.",
    ]
  }

  private func message(_ p: Params) throws -> Object {
    let row: Object?
    if let id = p.int("id") {
      row = try db.rows("SELECT \(fields) \(base) WHERE m.ROWID=? LIMIT 1", [id]).first
    } else if let guid = p.string("guid") {
      row = try db.rows("SELECT \(fields) \(base) WHERE m.guid=? LIMIT 1", [guid]).first
    } else {
      throw AppFailure("Pass id or guid.", code: "invalid")
    }
    guard let row, var message = try decorate([row]).first else {
      throw AppFailure("Message not found.", code: "not_found")
    }
    let context = min(50, max(0, p.int("context") ?? 0))
    if context > 0 {
      let (before, after) = try neighbors(of: message, count: context, p)
      message["context_before"] = before
      message["context_after"] = after
    }
    if p.bool("include_thread") == true, let guid = row["guid"] as? String {
      let root = (row["reply_to"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? guid
      if messageColumns.contains("thread_originator_guid") {
        message["thread"] = try decorate(
          db.rows(
            "SELECT \(fields) \(base) WHERE (m.guid=? OR m.thread_originator_guid=?) AND \(notReaction) ORDER BY m.date",
            [root, root]))
      }
    }
    return ["message": message]
  }

  private func unread(_ p: Params) throws -> Object {
    var q = try filters(p)
    q.add("m.is_from_me=0 AND m.is_read=0")
    let limit = p.page(100, max: 1000).limit
    let rows = try db.rows(
      "SELECT \(fields) \(base) \(q.sql) ORDER BY m.date DESC,m.ROWID DESC LIMIT ?",
      q.args + [limit + 1])
    let messages = try decorate(Array(rows.prefix(limit)))
    var order: [Int64] = []
    var grouped: [Int64: [Object]] = [:]
    for m in messages {
      guard let chat = m["chat_id"] as? Int64 else { continue }
      if grouped[chat] == nil { order.append(chat) }
      grouped[chat, default: []].append(m)
    }
    return [
      "conversations": order.map { chat -> Object in
        let list = grouped[chat] ?? []
        return [
          "chat_id": chat, "chat": list.first?["chat"] as Any, "unread_count": list.count,
          "messages": Array(list.reversed()),
        ]
      },
      "count": messages.count, "truncated": rows.count > limit,
      "note":
        "Read state is what this Mac knows; messages read on another device usually sync as read.",
    ]
  }

  private func attachments(_ p: Params) throws -> Object {
    var q = try filters(Params(p.raw.filter { $0.key != "type" }))
    if let type = p.string("type"), let clause = mimeClause(type) { q.add(clause) }
    if let name = p.string("filename") {
      q.add("au_match(coalesce(a.transfer_name,a.filename,''),?,0)", name)
    }
    if p.bool("include_stickers") != true, attachmentColumns.contains("is_sticker") {
      q.add("coalesce(a.is_sticker,0)=0")
    }
    if attachmentColumns.contains("hide_attachment") { q.add("coalesce(a.hide_attachment,0)=0") }
    let (limit, offset) = p.page(50, max: 1000)
    let rows = try db.rows(
      """
      SELECT \(attachmentFields),m.ROWID AS message_id,j.chat_id,m.is_from_me,h.id AS handle,m.date AS date_raw
      \(base) JOIN message_attachment_join ma ON ma.message_id=m.ROWID JOIN attachment a ON a.ROWID=ma.attachment_id
      \(q.sql) ORDER BY m.date DESC,a.ROWID DESC LIMIT ? OFFSET ?
      """, q.args + [limit + 1, offset])
    var names: [Int64: String] = [:]
    for chat in try loadChats(ids: Array(Set(rows.compactMap { $0["chat_id"] as? Int64 }))) {
      names[chat.id] = name(of: chat)
    }
    let list = rows.prefix(limit).map { r -> Object in
      var o = attachment(r)
      o["message_id"] = r["message_id"]
      o["chat_id"] = r["chat_id"]
      if let chat = r["chat_id"] as? Int64 { o["chat"] = names[chat] }
      if let date = r["date_raw"] as? Int64 { o["date"] = Dates.string(apple: date) }
      let handle = r["handle"] as? String
      o["from"] =
        (r["is_from_me"] as? Int64 ?? 0) != 0 ? "me" : (book.name(handle) ?? handle ?? "unknown")
      return o
    }
    return [
      "attachments": Array(list), "count": list.count,
      "next_offset": rows.count > limit ? offset + limit as Any : NSNull(),
    ]
  }

  private func stats(_ p: Params) throws -> Object {
    let q = try filters(p)
    let by = p.string("group_by") ?? "contact"
    let key: String
    switch by {
    case "contact": key = "h.id"
    case "chat": key = "j.chat_id"
    case "service": key = "m.service"
    case "day": key = "strftime('%Y-%m-%d',\(localTime))"
    case "week": key = "strftime('%Y-W%W',\(localTime))"
    case "month": key = "strftime('%Y-%m',\(localTime))"
    case "year": key = "strftime('%Y',\(localTime))"
    case "weekday": key = "strftime('%w',\(localTime))"
    case "hour": key = "strftime('%H',\(localTime))"
    case "none": key = "'all'"
    default: throw AppFailure("Unknown group_by \(by).", code: "invalid")
    }
    let rows = try db.rows(
      "SELECT \(key) AS bucket,count(*) AS total,sum(m.is_from_me) AS sent,min(m.date) AS first,max(m.date) AS last \(base) \(q.sql) GROUP BY bucket",
      q.args)
    struct Bucket {
      var label: String
      var total: Int64 = 0
      var sent: Int64 = 0
      var first = Int64.max
      var last = Int64.min
      var handles: Set<String> = []
    }
    var buckets: [String: Bucket] = [:]
    var chatNames: [Int64: String] = [:]
    if by == "chat" {
      for chat in try loadChats(ids: rows.compactMap { $0["bucket"] as? Int64 }) {
        chatNames[chat.id] = name(of: chat)
      }
    }
    let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    for r in rows {
      let raw = r["bucket"]
      var id: String
      var label: String
      switch by {
      case "contact":
        let handle = raw as? String
        let name = handle.flatMap { book.name($0) }
        id = name ?? handle ?? "-"
        label = name ?? handle ?? "Me, in group conversations"
      case "chat":
        let chat = raw as? Int64 ?? 0
        id = String(chat)
        label = chatNames[chat] ?? "Conversation \(chat)"
      case "weekday":
        id = raw as? String ?? ""
        label = Int(id).map { weekdays[$0] } ?? id
      default:
        id = (raw as? String) ?? (raw as? Int64).map(String.init) ?? "-"
        label = id
      }
      var b = buckets[id] ?? Bucket(label: label)
      b.total += r["total"] as? Int64 ?? 0
      b.sent += r["sent"] as? Int64 ?? 0
      b.first = min(b.first, r["first"] as? Int64 ?? .max)
      b.last = max(b.last, r["last"] as? Int64 ?? .min)
      if by == "contact", let handle = raw as? String { b.handles.insert(handle) }
      buckets[id] = b
    }
    let chronological = ["day", "week", "month", "year", "weekday", "hour"].contains(by)
    let sorted = buckets.sorted { a, b in
      chronological ? a.key < b.key : (a.value.total, b.key) > (b.value.total, a.key)
    }
    let (limit, offset) = p.page(50, max: 1000)
    let groups = sorted.dropFirst(offset).prefix(limit).map { id, b -> Object in
      var o: Object = [
        "group": b.label, "total": b.total, "sent": b.sent, "received": b.total - b.sent,
      ]
      if by == "chat" { o["chat_id"] = Int64(id) }
      if !b.handles.isEmpty { o["handles"] = b.handles.sorted() }
      if b.first != .max { o["first"] = Dates.string(apple: b.first) }
      if b.last != .min { o["last"] = Dates.string(apple: b.last) }
      return o
    }
    let total = buckets.values.reduce(0) { $0 + $1.total }
    let sent = buckets.values.reduce(0) { $0 + $1.sent }
    return [
      "group_by": by, "groups": Array(groups), "total_messages": total, "sent": sent,
      "received": total - sent, "group_count": buckets.count,
      "next_offset": offset + limit < sorted.count ? offset + limit as Any : NSNull(),
    ]
  }
}

/// Typed access to a command's parameters.
struct Params {
  let raw: Object
  init(_ raw: Object) { self.raw = raw }

  func string(_ key: String) -> String? {
    guard let value = raw[key] as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
  func int(_ key: String) -> Int? { (raw[key] as? NSNumber)?.intValue }
  func bool(_ key: String) -> Bool? { raw[key] as? Bool }
  func date(_ key: String) throws -> Date? {
    guard let value = string(key) else { return nil }
    guard let date = Dates.parse(value) else {
      throw AppFailure(
        "Invalid date for \(key): use ISO 8601, e.g. 2026-12-01 or 2026-12-01T09:00:00+00:00.",
        code: "invalid")
    }
    return date
  }
  func page(_ fallback: Int, max: Int) -> (limit: Int, offset: Int) {
    (Swift.min(max, Swift.max(1, int("limit") ?? fallback)), Swift.max(0, int("offset") ?? 0))
  }
}

enum Dates {
  private static let output: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.timeZone = .current
    return f
  }()

  static func string(_ date: Date) -> String { output.string(from: date) }

  /// Messages stores nanoseconds since 2001 (seconds in very old databases).
  static func string(apple value: Int64) -> String {
    let seconds = value > 100_000_000_000 ? Double(value) / 1e9 : Double(value)
    return string(Date(timeIntervalSinceReferenceDate: seconds))
  }

  static func apple(_ date: Date) -> Int64 {
    Int64((date.timeIntervalSinceReferenceDate * 1e9).rounded())
  }

  /// ISO 8601 with or without a time, offset or fractional seconds. Dates without an offset are local.
  static func parse(_ value: String) -> Date? {
    let iso = ISO8601DateFormatter()
    for options: ISO8601DateFormatter.Options in [
      [.withInternetDateTime], [.withInternetDateTime, .withFractionalSeconds],
    ] {
      iso.formatOptions = options
      if let date = iso.date(from: value) { return date }
    }
    let local = DateFormatter()
    local.locale = Locale(identifier: "en_US_POSIX")
    local.timeZone = .current
    for format in ["yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd HH:mm", "yyyy-MM-dd"]
    {
      local.dateFormat = format
      if let date = local.date(from: value) { return date }
    }
    return nil
  }
}
