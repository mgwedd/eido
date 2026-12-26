import Foundation

/// The columns the reader reads, per table. Every one is checked with `PRAGMA table_info` before
/// any query, and a missing one answers `schema_mismatch`: the reader never guesses at a schema
/// it has not checked. `chat_recoverable_message_join` (Recently Deleted) is deliberately absent:
/// it is never read.
public enum ChatSchema {
  public static let required: [String: [String]] = [
    "message": [
      "ROWID", "guid", "text", "attributedBody", "handle_id", "service", "date", "date_edited",
      "date_retracted", "is_from_me", "associated_message_type", "item_type",
      "is_system_message", "thread_originator_guid", "message_summary_info", "is_sent", "error",
    ],
    "chat": ["ROWID", "guid", "style", "display_name", "service_name"],
    "handle": ["ROWID", "id"],
    "chat_message_join": ["chat_id", "message_id"],
    "chat_handle_join": ["chat_id", "handle_id"],
    "attachment": [
      "ROWID", "transfer_name", "mime_type", "total_bytes", "is_sticker", "hide_attachment",
    ],
    "message_attachment_join": ["message_id", "attachment_id"],
  ]
}

/// chat.db's `chat.style` for a group chat and a direct chat. Other values fall back to the
/// participant count.
private let groupStyle: Int64 = 43
private let directStyle: Int64 = 45

/// Read-only access to chat.db for the reader's operations.
public final class ChatDB {
  let db: ReadOnlyDatabase
  /// Whether `chat_message_join` has `message_date`, Messages' own copy of `message.date`, which an
  /// index covers together with the chat. Without it the date is read from every message row.
  private let hasJoinDate: Bool

  /// Opens chat.db read-only and checks every column the reader needs.
  public init(path: String) throws {
    db = try ReadOnlyDatabase(path: path)
    for (table, columns) in ChatSchema.required {
      let present = try db.columns(of: table)
      guard columns.allSatisfy(present.contains) else { throw ChatDBError.schemaMismatch }
    }
    hasJoinDate = try db.columns(of: "chat_message_join").contains("message_date")
  }

  /// True when chat.db opens read-only and answers a query. No schema check: `status` reports
  /// only whether the file is readable.
  public static func readable(path: String) -> Bool {
    (try? ReadOnlyDatabase(path: path)) != nil
  }

  // MARK: doctor

  public func counts() throws -> RowCounts {
    func count(_ table: String) throws -> Int64 {
      try db.rows("SELECT count(*) FROM \(table)") { $0.int(0) }.first ?? 0
    }
    return RowCounts(
      chats: try count("chat"), messages: try count("message"), handles: try count("handle"),
      attachments: try count("attachment"))
  }

  // MARK: conversations

  /// Every conversation's metadata, newest first, at most 2,000. A chat whose guid cannot be put
  /// on the wire is left out.
  public func conversations() throws -> [Conversation] {
    try db.snapshot {
      let participants = try participantsByChat()
      let scanned = """
        (SELECT MAX(m.date) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
         WHERE j.chat_id = c.ROWID)
        """
      // One index seek per chat. A chat whose copies were never filled in (0) is read the long way.
      let last =
        hasJoinDate
        ? """
        COALESCE(NULLIF((SELECT MAX(j.message_date) FROM chat_message_join j
          WHERE j.chat_id = c.ROWID), 0), \(scanned))
        """ : scanned
      // EXISTS stops at the owner's first message, so only chats never written to are read whole.
      let chats = try db.rows(
        """
        SELECT c.ROWID, c.guid, c.style, c.display_name, \(last) AS last,
          EXISTS (SELECT 1 FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
            WHERE j.chat_id = c.ROWID AND m.is_from_me = 1 AND IFNULL(m.is_system_message, 0) = 0
              AND IFNULL(m.item_type, 0) = 0 AND IFNULL(m.associated_message_type, 0) = 0),
          CASE WHEN c.service_name IN ('iMessage', 'SMS', 'RCS') THEN c.service_name ELSE
            (SELECT m.service FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id
             WHERE j.chat_id = c.ROWID ORDER BY j.message_id DESC LIMIT 1) END
        FROM chat c ORDER BY last IS NULL, last DESC, c.ROWID DESC
        """
      ) { row -> Conversation? in
        guard let guid = row.text(1), isWireGUID(guid) else { return nil }
        let members = participants[row.int(0)] ?? []
        let style = row.optionalInt(2)
        let isGroup = style == groupStyle || (style != directStyle && members.count > 1)
        let name = row.text(3).map { clipped($0, to: WireLimits.displayNameLength) }
        return Conversation(
          guid: guid, service: wireService(row.text(6)), style: isGroup ? "group" : "direct",
          displayName: name?.isEmpty == false ? name : nil, participants: members,
          lastMessageAt: row.optionalInt(4).map(isoDate), writtenTo: row.int(5) != 0)
      }
      return Array(chats.compactMap { $0 }.prefix(WireLimits.conversations))
    }
  }

  /// The other people's handles by chat, in join order. One address has a `handle` row per service,
  /// and a chat that carries both iMessage and SMS (macOS 26 and later) joins each of them, so a
  /// repeated address is one participant.
  private func participantsByChat() throws -> [Int64: [String]] {
    var participants: [Int64: [String]] = [:]
    for (chat, handle) in try db.rows(
      """
      SELECT j.chat_id, h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
      ORDER BY j.rowid
      """, map: { ($0.int(0), $0.text(1)) })
    {
      let members = participants[chat] ?? []
      guard let handle = bounded(handle, WireLimits.handleLength),
        members.count < WireLimits.participants, !members.contains(handle)
      else { continue }
      participants[chat] = members + [handle]
    }
    return participants
  }

  // MARK: present

  /// The guids in `guids` that `chat_message_join` still links to one of `chats`, in request
  /// order, each once.
  public func present(chats: [String], guids: [String]) throws -> [String] {
    var found = Set<String>()
    let chatValues = chats.map(SQLValue.text)
    let chatList = placeholders(chats.count)
    for start in stride(from: 0, to: guids.count, by: 500) {
      let chunk = Array(guids[start..<min(start + 500, guids.count)])
      let rows = try db.rows(
        """
        SELECT DISTINCT m.guid FROM message m
        JOIN chat_message_join j ON j.message_id = m.ROWID JOIN chat c ON c.ROWID = j.chat_id
        WHERE c.guid IN (\(chatList)) AND m.guid IN (\(placeholders(chunk.count)))
        """, chatValues + chunk.map(SQLValue.text)
      ) { $0.text(0) }
      found.formUnion(rows.compactMap { $0 })
    }
    var seen = Set<String>()
    return guids.filter { found.contains($0) && seen.insert($0).inserted }
  }

  // MARK: tail

  /// The newest `limit` messages of one chat, newest first, read from one snapshot. The gate reads
  /// it back after a send, to learn whether Messages delivered the message (`delivery`).
  public func tail(chat: String, limit: Int) throws -> [Message] {
    try db.snapshot {
      try fetch(.newest, chats: [chat], limit: limit).compactMap(message)
    }
  }

  // MARK: sync

  /// One page of `sync`, read from one snapshot. First the messages at or below `cursor.rowid`
  /// whose edit or unsend time is after `cursor.changedAt`, in change order; then, with the room
  /// left, the messages above `cursor.rowid` in ROWID order. Rows that are not returned (tapbacks,
  /// system rows, empty rows) still move the cursor, so a page can hold fewer messages than
  /// `limit` while `more` is true. A last page with room to spare also repeats the changes of the
  /// `lateChange` before `cursor.changedAt`. The page itself is sorted oldest first.
  public func sync(chats: [String], cursor: SyncCursor?, limit: Int) throws -> SyncPage {
    let start = cursor ?? SyncCursor(rowid: 0, changedAt: 0)
    return try db.snapshot {
      var next = start
      var taken: [RawMessage]
      var more: Bool
      let changed = try fetch(
        .changed(upTo: start.rowid, since: start.changedAt), chats: chats, limit: limit + 1)
      if changed.count > limit {
        // The cursor keeps one change time, so a page must not end inside a run of equal times:
        // the rest of the run would be skipped. The run is dropped and comes on the next page,
        // unless it fills the whole page, which takes more than `limit` edits in one nanosecond.
        let boundary = changed[limit].change
        let page = Array(changed.prefix(limit))
        let whole = page.filter { $0.change < boundary }
        taken = whole.isEmpty ? page : whole
        next.changedAt = taken.last?.change ?? start.changedAt
        more = true
      } else {
        next.changedAt = changed.last?.change ?? start.changedAt
        let room = limit - changed.count
        let fresh = try fetch(.added(after: start.rowid), chats: chats, limit: room + 1)
        let added = Array(fresh.prefix(room))
        next.rowid = added.last?.rowid ?? start.rowid
        // Every change after `start.changedAt` at or below the old ROWID is on this page, and the
        // new rows are returned as they are now, so the cursor moves past their changes too.
        // Otherwise the next page would send every edited new row again.
        next.changedAt = max(next.changedAt, added.map(\.change).max() ?? 0)
        taken = changed + added
        more = fresh.count > room
        // Neither the cursor nor `more` depends on these, so repeats never hold up the sync.
        if !more, added.count < room, start.changedAt > 0 {
          taken += try fetch(
            .repeated(
              upTo: start.rowid, after: max(0, start.changedAt - Self.lateChange),
              through: start.changedAt),
            chats: chats, limit: room - added.count)
        }
      }
      let messages = try taken.sorted { $0.rowid < $1.rowid }.compactMap(message)
      return SyncPage(messages: messages, nextCursor: next, more: more)
    }
  }

  /// An edit or unsend carries the time it was made, so one that reaches the Mac late can be older
  /// than the cursor. Ten minutes, in chat.db's nanoseconds, cover a slow delivery and clocks that
  /// differ; the caller already has most of what is read again, and a repeat changes nothing.
  static let lateChange: Int64 = 600 * 1_000_000_000

  /// Which messages `fetch` reads.
  private enum Selection {
    /// Above a ROWID, in ROWID order.
    case added(after: Int64)
    /// At or below a ROWID and edited or unsent after a time, in change order.
    case changed(upTo: Int64, since: Int64)
    /// At or below a ROWID and edited or unsent after a time up to another, latest change first.
    case repeated(upTo: Int64, after: Int64, through: Int64)
    /// The highest ROWIDs, highest first.
    case newest
  }

  /// A message row as read, before it is filtered and shaped.
  struct RawMessage {
    var rowid: Int64
    var guid: String?
    var text: String?
    var attributedBody: Data?
    var service: String?
    var fromMe: Bool
    var date: Int64
    var edited: Int64
    var retracted: Int64
    var associatedType: Int64
    var itemType: Int64
    var system: Bool
    var replyTo: String?
    var summary: Data?
    var isSent: Bool
    var errorCode: Int64
    var handle: String?
    var chat: String
    var chatService: String?
    var change: Int64 { max(edited, retracted) }
  }

  /// Messages linked to one of `chats` through `chat_message_join` (never the Recently Deleted
  /// join), with the first requested chat each is linked to. The ROWID bound and, where the order
  /// allows it, the limit apply to the join, so a sync with nothing new reads no message row for
  /// them. A join row without its message still counts and carries no guid.
  private func fetch(_ selection: Selection, chats: [String], limit: Int) throws -> [RawMessage] {
    let change = "MAX(IFNULL(m.date_edited, 0), IFNULL(m.date_retracted, 0))"
    let bound: String
    let cut: String
    let rest: String
    let values: [SQLValue]
    switch selection {
    case .added(let after):
      bound = "AND j.message_id > ?"
      cut = "ORDER BY j.message_id LIMIT ?"
      rest = "ORDER BY p.mid"
      values = [.int(after), .int(Int64(limit))]
    case .newest:
      bound = ""
      cut = "ORDER BY j.message_id DESC LIMIT ?"
      rest = "ORDER BY p.mid DESC"
      values = [.int(Int64(limit))]
    case .changed(let upTo, let since):
      bound = "AND j.message_id <= ?"
      cut = ""
      rest = "WHERE \(change) > ? ORDER BY \(change), p.mid LIMIT ?"
      values = [.int(upTo), .int(since), .int(Int64(limit))]
    case .repeated(let upTo, let after, let through):
      bound = "AND j.message_id <= ?"
      cut = ""
      rest = "WHERE \(change) > ? AND \(change) <= ? ORDER BY \(change) DESC, p.mid LIMIT ?"
      values = [.int(upTo), .int(after), .int(through), .int(Int64(limit))]
    }
    return try db.rows(
      """
      WITH picked AS (
        SELECT j.message_id AS mid, MIN(c.ROWID) AS cid FROM chat_message_join j
        JOIN chat c ON c.ROWID = j.chat_id WHERE c.guid IN (\(placeholders(chats.count))) \(bound)
        GROUP BY j.message_id \(cut))
      SELECT p.mid, m.guid, m.text, m.attributedBody, m.service, m.is_from_me, m.date,
        m.date_edited, m.date_retracted, m.associated_message_type, m.item_type,
        m.is_system_message, m.thread_originator_guid, m.message_summary_info, h.id, c.guid,
        c.service_name, m.is_sent, m.error
      FROM picked p JOIN chat c ON c.ROWID = p.cid LEFT JOIN message m ON m.ROWID = p.mid
      LEFT JOIN handle h ON h.ROWID = m.handle_id \(rest)
      """, chats.map(SQLValue.text) + values
    ) { row in
      RawMessage(
        rowid: row.int(0), guid: row.text(1), text: row.text(2), attributedBody: row.blob(3),
        service: row.text(4), fromMe: row.int(5) != 0, date: row.int(6), edited: row.int(7),
        retracted: row.int(8), associatedType: row.int(9), itemType: row.int(10),
        system: row.int(11) != 0, replyTo: row.text(12), summary: row.blob(13),
        isSent: row.int(17) != 0, errorCode: row.int(18),
        handle: row.text(14), chat: row.text(15) ?? "", chatService: row.text(16))
    }
  }

  /// Shapes one row for the wire, or nil when it is not returned: a tapback, a system row, an
  /// empty row, or one whose guid cannot be put on the wire.
  func message(_ raw: RawMessage) throws -> Message? {
    guard let guid = raw.guid, isWireGUID(guid), isWireGUID(raw.chat), raw.associatedType == 0,
      raw.itemType == 0, !raw.system
    else { return nil }
    // `attributedBody` can still hold what was unsent, so it is not read when `text` shows nothing
    // and the summary lists retracted parts.
    let unsent =
      raw.retracted > 0
      || (Self.shownText(raw.text) == nil && Self.hasRetractedParts(raw.summary))
    let attachments = try attachments(of: raw.rowid)
    let content: MessageContent
    var shown = attachments
    if unsent {
      content = .unsent
      shown = []
    } else if let body = Self.bodyText(raw) {
      content = OneTimeCode.contains(body) ? .redacted : .text(clipped(body, to: WireLimits.textLength))
    } else if !attachments.isEmpty {
      content = .none
    } else {
      return nil
    }
    return Message(
      rowid: raw.rowid, guid: guid, chat: raw.chat,
      service: wireService(raw.service ?? raw.chatService),
      sender: raw.fromMe ? nil : bounded(raw.handle, WireLimits.handleLength),
      fromMe: raw.fromMe, sentAt: isoDate(raw.date),
      editedAt: raw.edited > 0 ? isoDate(raw.edited) : nil, content: content,
      attachments: shown, delivery: Self.delivery(raw),
      replyTo: raw.replyTo.flatMap { isWireGUID($0) ? $0 : nil })
  }

  /// For a message the owner sent: `failed` when Messages recorded an error, `sent` when it marks
  /// the message sent, nil while neither is known. Never set for a received message. An error wins
  /// over the sent flag, which Messages can leave set on a message that later failed.
  static func delivery(_ raw: RawMessage) -> String? {
    guard raw.fromMe else { return nil }
    if raw.errorCode != 0 { return "failed" }
    return raw.isSent ? "sent" : nil
  }

  /// The body: `text`, or the string in `attributedBody` when `text` holds nothing to show.
  /// Attachment (U+FFFC) and app payload (U+FFFD) markers are removed, then surrounding white
  /// space. Nil when nothing is left.
  static func bodyText(_ raw: RawMessage) -> String? {
    shownText(raw.text) ?? shownText(raw.attributedBody.flatMap(TypedStream.body))
  }

  private static func shownText(_ source: String?) -> String? {
    guard let source else { return nil }
    let cleaned = String(
      String.UnicodeScalarView(source.unicodeScalars.filter { $0 != "\u{FFFC}" && $0 != "\u{FFFD}" })
    ).trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned.isEmpty ? nil : cleaned
  }

  /// True when `message_summary_info` lists retracted parts (`rp`). It is a binary property list
  /// read with `PropertyListSerialization`, which builds only property list types: no class
  /// named in the data is instantiated.
  static func hasRetractedParts(_ summary: Data?) -> Bool {
    guard let summary, !summary.isEmpty,
      let plist = try? PropertyListSerialization.propertyList(from: summary, format: nil),
      let parts = (plist as? [String: Any])?["rp"]
    else { return false }
    if let list = parts as? [Any] { return !list.isEmpty }
    if let map = parts as? [String: Any] { return !map.isEmpty }
    return false
  }

  /// Attachment metadata for one message: sticker and hidden attachments are dropped, and no
  /// path is read.
  private func attachments(of message: Int64) throws -> [AttachmentInfo] {
    let rows = try db.rows(
      """
      SELECT a.transfer_name, a.mime_type, a.total_bytes FROM message_attachment_join j
      JOIN attachment a ON a.ROWID = j.attachment_id
      WHERE j.message_id = ? AND IFNULL(a.is_sticker, 0) = 0 AND IFNULL(a.hide_attachment, 0) = 0
      ORDER BY a.ROWID
      """, [.int(message)]
    ) { row in
      AttachmentInfo(
        name: row.text(0).flatMap {
          $0.isEmpty ? nil : clipped($0, to: WireLimits.attachmentNameLength)
        },
        mime: bounded(row.text(1), WireLimits.mimeLength),
        bytes: row.optionalInt(2).flatMap { $0 >= 0 ? $0 : nil })
    }
    return Array(rows.prefix(WireLimits.attachmentsPerMessage))
  }
}

private func placeholders(_ count: Int) -> String {
  Array(repeating: "?", count: count).joined(separator: ",")
}
