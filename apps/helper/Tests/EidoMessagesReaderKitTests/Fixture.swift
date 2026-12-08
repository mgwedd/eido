import Foundation
import SQLite3
import XCTest

@testable import EidoMessagesReaderKit

/// The tables of a macOS chat.db that the reader touches, with their full column lists as
/// Messages creates them, so the fixture is shaped like the real file and not like the reader's
/// queries. Every name, handle and text in the rows below is invented; handles are at
/// `example.invalid` or in the fictional +1 555 01xx range.
let chatDBTables: [(name: String, columns: [String])] = [
  (
    "message",
    [
      "ROWID INTEGER PRIMARY KEY AUTOINCREMENT", "guid TEXT UNIQUE NOT NULL", "text TEXT",
      "replace INTEGER DEFAULT 0", "service_center TEXT", "handle_id INTEGER DEFAULT 0",
      "subject TEXT", "country TEXT", "attributedBody BLOB", "version INTEGER DEFAULT 0",
      "type INTEGER DEFAULT 0", "service TEXT", "account TEXT", "account_guid TEXT",
      "error INTEGER DEFAULT 0", "date INTEGER", "date_read INTEGER", "date_delivered INTEGER",
      "is_delivered INTEGER DEFAULT 0", "is_finished INTEGER DEFAULT 0",
      "is_emote INTEGER DEFAULT 0", "is_from_me INTEGER DEFAULT 0", "is_empty INTEGER DEFAULT 0",
      "is_delayed INTEGER DEFAULT 0", "is_auto_reply INTEGER DEFAULT 0",
      "is_prepared INTEGER DEFAULT 0", "is_read INTEGER DEFAULT 0",
      "is_system_message INTEGER DEFAULT 0", "is_sent INTEGER DEFAULT 0",
      "has_dd_results INTEGER DEFAULT 0", "is_service_message INTEGER DEFAULT 0",
      "is_forward INTEGER DEFAULT 0", "was_downgraded INTEGER DEFAULT 0",
      "is_archive INTEGER DEFAULT 0", "cache_has_attachments INTEGER DEFAULT 0",
      "cache_roomnames TEXT", "was_data_detected INTEGER DEFAULT 0",
      "was_deduplicated INTEGER DEFAULT 0", "is_audio_message INTEGER DEFAULT 0",
      "is_played INTEGER DEFAULT 0", "date_played INTEGER", "item_type INTEGER DEFAULT 0",
      "other_handle INTEGER DEFAULT 0", "group_title TEXT", "group_action_type INTEGER DEFAULT 0",
      "share_status INTEGER DEFAULT 0", "share_direction INTEGER DEFAULT 0",
      "is_expirable INTEGER DEFAULT 0", "expire_state INTEGER DEFAULT 0",
      "message_action_type INTEGER DEFAULT 0", "message_source INTEGER DEFAULT 0",
      "associated_message_guid TEXT", "associated_message_type INTEGER DEFAULT 0",
      "balloon_bundle_id TEXT", "payload_data BLOB", "expressive_send_style_id TEXT",
      "associated_message_range_location INTEGER DEFAULT 0",
      "associated_message_range_length INTEGER DEFAULT 0",
      "time_expressive_send_played INTEGER DEFAULT 0", "message_summary_info BLOB",
      "ck_sync_state INTEGER DEFAULT 0", "ck_record_id TEXT", "ck_record_change_tag TEXT",
      "destination_caller_id TEXT", "is_corrupt INTEGER DEFAULT 0", "reply_to_guid TEXT",
      "sort_id INTEGER", "is_spam INTEGER DEFAULT 0", "has_unseen_mention INTEGER DEFAULT 0",
      "thread_originator_guid TEXT", "thread_originator_part TEXT", "syndication_ranges TEXT",
      "synced_syndication_ranges TEXT", "was_delivered_quietly INTEGER DEFAULT 0",
      "did_notify_recipient INTEGER DEFAULT 0", "date_retracted INTEGER DEFAULT 0",
      "date_edited INTEGER DEFAULT 0", "was_detonated INTEGER DEFAULT 0",
      "part_count INTEGER", "is_stewie INTEGER DEFAULT 0", "is_sos INTEGER DEFAULT 0",
      "is_critical INTEGER DEFAULT 0", "bia_reference_id TEXT", "is_kt_verified INTEGER DEFAULT 0",
      "fallback_hash TEXT", "associated_message_emoji TEXT",
      "is_pending_satellite_send INTEGER DEFAULT 0", "needs_relay INTEGER DEFAULT 0",
      "schedule_type INTEGER DEFAULT 0", "schedule_state INTEGER DEFAULT 0",
      "sent_or_received_off_grid INTEGER DEFAULT 0",
    ]
  ),
  (
    "chat",
    [
      "ROWID INTEGER PRIMARY KEY AUTOINCREMENT", "guid TEXT UNIQUE NOT NULL", "style INTEGER",
      "state INTEGER", "account_id TEXT", "properties BLOB", "chat_identifier TEXT",
      "service_name TEXT", "room_name TEXT", "account_login TEXT",
      "is_archived INTEGER DEFAULT 0", "last_addressed_handle TEXT", "display_name TEXT",
      "group_id TEXT", "is_filtered INTEGER DEFAULT 0", "successful_query INTEGER",
      "engram_id TEXT", "server_change_token TEXT", "ck_sync_state INTEGER DEFAULT 0",
      "original_group_id TEXT", "last_read_message_timestamp INTEGER DEFAULT 0",
      "cloudkit_record_id TEXT", "last_addressed_sim_id TEXT",
      "is_blackholed INTEGER DEFAULT 0", "syndication_date INTEGER DEFAULT 0",
      "syndication_type INTEGER DEFAULT 0", "is_recovered INTEGER DEFAULT 0",
      "is_deleting_incoming_messages INTEGER DEFAULT 0",
    ]
  ),
  (
    "handle",
    [
      "ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE", "id TEXT NOT NULL", "country TEXT",
      "service TEXT NOT NULL", "uncanonicalized_id TEXT", "person_centric_id TEXT",
      "UNIQUE (id, service)",
    ]
  ),
  (
    "chat_message_join",
    [
      "chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE",
      "message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE",
      "message_date INTEGER DEFAULT 0", "PRIMARY KEY (chat_id, message_id)",
    ]
  ),
  (
    "chat_handle_join",
    [
      "chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE",
      "handle_id INTEGER REFERENCES handle (ROWID) ON DELETE CASCADE",
      "UNIQUE(chat_id, handle_id)",
    ]
  ),
  (
    "attachment",
    [
      "ROWID INTEGER PRIMARY KEY AUTOINCREMENT", "guid TEXT UNIQUE NOT NULL",
      "created_date INTEGER DEFAULT 0", "start_date INTEGER DEFAULT 0", "filename TEXT",
      "uti TEXT", "mime_type TEXT", "transfer_state INTEGER DEFAULT 0",
      "is_outgoing INTEGER DEFAULT 0", "user_info BLOB", "transfer_name TEXT",
      "total_bytes INTEGER DEFAULT 0", "is_sticker INTEGER DEFAULT 0", "sticker_user_info BLOB",
      "attribution_info BLOB", "hide_attachment INTEGER DEFAULT 0",
      "ck_sync_state INTEGER DEFAULT 0", "ck_server_change_token_blob BLOB", "ck_record_id TEXT",
      "original_guid TEXT UNIQUE NOT NULL", "is_commsafety_sensitive INTEGER DEFAULT 0",
      "emoji_image_content_identifier TEXT", "emoji_image_short_description TEXT",
      "preview_generation_state INTEGER DEFAULT 0",
    ]
  ),
  (
    "message_attachment_join",
    [
      "message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE",
      "attachment_id INTEGER REFERENCES attachment (ROWID) ON DELETE CASCADE",
      "UNIQUE(message_id, attachment_id)",
    ]
  ),
  (
    "chat_recoverable_message_join",
    [
      "chat_id INTEGER REFERENCES chat (ROWID) ON DELETE CASCADE",
      "message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE",
      "delete_date INTEGER", "ck_sync_state INTEGER DEFAULT 0",
      "PRIMARY KEY (chat_id, message_id)",
    ]
  ),
]

/// A chat.db date: `seconds` after 2023-03-08T20:26:40Z, in nanoseconds since 2001-01-01.
func appleNanos(_ seconds: Int64) -> Int64 { (700_000_000 + seconds) * 1_000_000_000 }

/// An `NSArchiver` typedstream of an `NSMutableAttributedString` whose string is `text`, laid out
/// as Messages writes `attributedBody`: header, class chain, the `NSString` entry, the `+` C
/// string with its byte count, then the attribute run.
func typedStream(_ text: String) -> Data {
  func lengthTag(_ count: Int) -> [UInt8] {
    if count < 0x80 { return [UInt8(count)] }
    if count <= 0xffff { return [0x81, UInt8(count & 0xff), UInt8(count >> 8)] }
    return [0x82] + (0..<4).map { UInt8(count >> (8 * $0) & 0xff) }
  }
  func name(_ value: String) -> [UInt8] { [UInt8(value.utf8.count)] + Array(value.utf8) }
  let utf8 = Array(text.utf8)
  var bytes: [UInt8] = [0x04] + name("streamtyped") + [0x81, 0xe8, 0x03, 0x84, 0x01, 0x40]
  bytes += [0x84, 0x84, 0x84] + name("NSMutableAttributedString") + [0x00]
  bytes += [0x84, 0x84] + name("NSAttributedString") + [0x00]
  bytes += [0x84, 0x84] + name("NSObject") + [0x00, 0x85, 0x92, 0x84, 0x84, 0x84]
  bytes += name("NSString") + [0x01, 0x94, 0x84, 0x01, 0x2b] + lengthTag(utf8.count) + utf8
  bytes += [0x86, 0x84, 0x02, 0x69, 0x49, 0x01] + lengthTag(text.utf16.count) + [0x92]
  bytes += [0x84, 0x84, 0x84] + name("NSDictionary") + [0x00, 0x94, 0x84, 0x01, 0x69, 0x00, 0x86]
  bytes += [0x86]
  return Data(bytes)
}

/// A binary property list for `message_summary_info`.
func summaryInfo(_ dictionary: [String: Any]) throws -> Data {
  try PropertyListSerialization.data(fromPropertyList: dictionary, format: .binary, options: 0)
}

/// A synthetic chat.db in a temporary directory, written through its own read-write connection.
final class FixtureDB {
  let directory: String
  let path: String
  private var handle: OpaquePointer?

  /// Creates the tables, leaving `omitting` (`table.column`) out to model another schema.
  init(omitting: String? = nil) throws {
    directory = NSTemporaryDirectory() + "eido-reader-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
    path = directory + "/chat.db"
    guard sqlite3_open(path, &handle) == SQLITE_OK else { throw ChatDBError.unavailable }
    // Messages keeps chat.db in WAL mode.
    try exec("PRAGMA journal_mode=WAL")
    for table in chatDBTables {
      let columns = table.columns.filter { column in
        "\(table.name).\(column.split(separator: " ")[0])" != omitting
      }
      try exec("CREATE TABLE \(table.name) (\(columns.joined(separator: ", ")))")
    }
  }

  deinit {
    sqlite3_close(handle)
    try? FileManager.default.removeItem(atPath: directory)
  }

  func exec(_ sql: String) throws {
    var error: UnsafeMutablePointer<CChar>?
    guard sqlite3_exec(handle, sql, nil, nil, &error) == SQLITE_OK else {
      let message = error.map { String(cString: $0) } ?? "?"
      sqlite3_free(error)
      XCTFail("fixture SQL failed: \(message): \(sql)")
      throw ChatDBError.unavailable
    }
  }

  /// Inserts one row with bound values and returns its ROWID.
  @discardableResult
  func insert(_ table: String, _ values: [String: Any?]) throws -> Int64 {
    let keys = Array(values.keys)
    let sql =
      "INSERT INTO \(table) (\(keys.joined(separator: ","))) VALUES (\(keys.map { _ in "?" }.joined(separator: ",")))"
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else {
      throw ChatDBError.unavailable
    }
    defer { sqlite3_finalize(statement) }
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    for (index, key) in keys.enumerated() {
      let position = Int32(index + 1)
      switch values[key] ?? nil {
      case let value as Int64: sqlite3_bind_int64(statement, position, value)
      case let value as Int: sqlite3_bind_int64(statement, position, Int64(value))
      case let value as String: sqlite3_bind_text(statement, position, value, -1, transient)
      case let value as Data:
        _ = value.withUnsafeBytes {
          sqlite3_bind_blob(statement, position, $0.baseAddress, Int32(value.count), transient)
        }
      default: sqlite3_bind_null(statement, position)
      }
    }
    guard sqlite3_step(statement) == SQLITE_DONE else { throw ChatDBError.unavailable }
    return sqlite3_last_insert_rowid(handle)
  }

  // MARK: Builders

  @discardableResult
  func chat(_ guid: String, style: Int, service: String = "iMessage", name: String? = nil,
    handles: [Int64]) throws -> Int64
  {
    let id = try insert(
      "chat",
      [
        "guid": guid, "style": style, "service_name": service, "display_name": name ?? "",
        "chat_identifier": guid,
      ])
    for handle in handles { try insert("chat_handle_join", ["chat_id": id, "handle_id": handle]) }
    return id
  }

  @discardableResult
  func handle(_ id: String, service: String = "iMessage") throws -> Int64 {
    try insert("handle", ["id": id, "service": service])
  }

  /// A message linked to `chat` through `chat_message_join`, with Messages' defaults for every
  /// other column. `fields` overrides any column.
  @discardableResult
  func message(_ guid: String, chat: Int64?, at seconds: Int64, _ fields: [String: Any?] = [:])
    throws -> Int64
  {
    var values: [String: Any?] = [
      "guid": guid, "date": appleNanos(seconds), "service": "iMessage", "is_from_me": 0,
      "handle_id": 0, "date_edited": 0, "date_retracted": 0,
    ]
    values.merge(fields) { $1 }
    let id = try insert("message", values)
    if let chat {
      try insert(
        "chat_message_join",
        ["chat_id": chat, "message_id": id, "message_date": appleNanos(seconds)])
    }
    return id
  }

  @discardableResult
  func attachment(on message: Int64, name: String?, mime: String?, bytes: Int64?,
    sticker: Bool = false, hidden: Bool = false) throws -> Int64
  {
    let guid = UUID().uuidString
    let id = try insert(
      "attachment",
      [
        "guid": guid, "original_guid": guid, "transfer_name": name, "mime_type": mime,
        "total_bytes": bytes, "is_sticker": sticker ? 1 : 0, "hide_attachment": hidden ? 1 : 0,
        "filename": "~/Library/Messages/Attachments/00/00/\(guid)/\(name ?? "file")",
      ])
    try insert("message_attachment_join", ["message_id": message, "attachment_id": id])
    return id
  }
}

/// The JSON object of a reply body.
func object(_ data: Data) throws -> [String: Any] {
  try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any])
}

/// The `result` of an `ok: true` reply.
func result(_ data: Data, file: StaticString = #filePath, line: UInt = #line) throws -> [String: Any] {
  let reply = try object(data)
  XCTAssertEqual(reply["ok"] as? Bool, true, "reply: \(String(decoding: data, as: UTF8.self))",
    file: file, line: line)
  return try XCTUnwrap(reply["result"] as? [String: Any], file: file, line: line)
}

/// The code of an `ok: false` reply.
func code(_ data: Data) -> String? {
  guard let reply = try? object(data), reply["ok"] as? Bool == false else { return nil }
  return reply["code"] as? String
}

func requestBody(_ object: [String: Any]) throws -> Data {
  try JSONSerialization.data(withJSONObject: object)
}
