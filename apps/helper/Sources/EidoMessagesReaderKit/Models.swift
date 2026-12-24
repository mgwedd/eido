import Foundation

/// `messages-sync-cursor`: the highest ROWID returned and the highest `date_edited` or
/// `date_retracted` seen, in chat.db's raw units.
public struct SyncCursor: Equatable, Encodable, Sendable {
  public var rowid: Int64
  public var changedAt: Int64

  public init(rowid: Int64, changedAt: Int64) {
    self.rowid = rowid
    self.changedAt = changedAt
  }

  enum CodingKeys: String, CodingKey { case rowid, changedAt }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(rowid, forKey: .rowid)
    // A decimal string: the value exceeds a JSON number's exact range.
    try container.encode(String(changedAt), forKey: .changedAt)
  }
}

/// `messages-conversation`.
public struct Conversation: Equatable, Encodable {
  public var guid: String
  public var service: String
  public var style: String
  public var displayName: String?
  public var participants: [String]
  public var lastMessageAt: String?
  public var writtenTo: Bool

  enum CodingKeys: String, CodingKey {
    case guid, service, style, displayName, participants, lastMessageAt, writtenTo
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(guid, forKey: .guid)
    try container.encode(service, forKey: .service)
    try container.encode(style, forKey: .style)
    // Both are required and nullable, so a missing value is written as null, not left out.
    try container.encode(displayName, forKey: .displayName)
    try container.encode(participants, forKey: .participants)
    try container.encode(lastMessageAt, forKey: .lastMessageAt)
    try container.encode(writtenTo, forKey: .writtenTo)
  }
}

/// `messages-message` content.
public enum MessageContent: Equatable, Encodable {
  case text(String)
  case redacted
  case unsent
  case none

  enum CodingKeys: String, CodingKey { case kind, text, reason }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case .text(let text):
      try container.encode("text", forKey: .kind)
      try container.encode(text, forKey: .text)
    case .redacted:
      try container.encode("redacted", forKey: .kind)
      try container.encode("verification-code", forKey: .reason)
    case .unsent: try container.encode("unsent", forKey: .kind)
    case .none: try container.encode("none", forKey: .kind)
    }
  }
}

/// Attachment metadata: no path, no bytes. Each field is left out when chat.db has no value.
public struct AttachmentInfo: Equatable, Encodable {
  public var name: String?
  public var mime: String?
  public var bytes: Int64?
}

/// `messages-message`. Optional fields are left out of the JSON when nil.
public struct Message: Equatable, Encodable {
  public var rowid: Int64
  public var guid: String
  public var chat: String
  public var service: String
  public var sender: String?
  public var fromMe: Bool
  public var sentAt: String
  public var editedAt: String?
  public var content: MessageContent
  public var attachments: [AttachmentInfo]
  public var delivery: String?
  public var replyTo: String?
}

/// `messages-reader-sync-page`.
public struct SyncPage: Equatable, Encodable {
  public var messages: [Message]
  public var nextCursor: SyncCursor
  public var more: Bool
}

/// `messages-reader-doctor` counts.
public struct RowCounts: Equatable, Encodable {
  public var chats: Int64
  public var messages: Int64
  public var handles: Int64
  public var attachments: Int64
}

/// Limits from the wire schemas.
enum WireLimits {
  static let guidLength = 256
  static let handleLength = 320
  static let displayNameLength = 512
  static let textLength = 100_000
  static let attachmentNameLength = 512
  static let mimeLength = 255
  static let attachmentsPerMessage = 32
  static let participants = 100
  static let conversations = 2_000
  static let requestedChats = 1_000
  static let requestedHandles = 2_000
}

/// `^[\x21-\x7e]+$` with a maximum length: the shape of every guid on the wire.
func isWireGUID(_ value: String) -> Bool {
  !value.isEmpty && value.utf8.count <= WireLimits.guidLength
    && value.utf8.allSatisfy { $0 >= 0x21 && $0 <= 0x7e }
}

/// `value` cut to at most `limit` Unicode scalars, which is how JSON Schema counts length.
func clipped(_ value: String, to limit: Int) -> String {
  value.unicodeScalars.count <= limit
    ? value : String(String.UnicodeScalarView(value.unicodeScalars.prefix(limit)))
}

/// A non-empty string of at most `limit` scalars, or nil.
func bounded(_ value: String?, _ limit: Int) -> String? {
  guard let value, !value.isEmpty, value.unicodeScalars.count <= limit else { return nil }
  return value
}

/// The wire service for a chat.db service name.
func wireService(_ raw: String?) -> String {
  switch raw {
  case "iMessage", "SMS", "RCS": return raw ?? "other"
  default: return "other"
  }
}

/// Seconds between the Unix epoch and chat.db's epoch, 2001-01-01T00:00:00Z.
let appleEpochOffset: Int64 = 978_307_200

/// A chat.db date as ISO 8601 UTC with milliseconds. Values above 10^12 are nanoseconds (macOS
/// 10.13 and later); smaller ones are seconds. Negative values count as the epoch.
func isoDate(_ raw: Int64) -> String {
  let value = max(raw, 0)
  let seconds: Int64
  let millis: Int64
  if value > 1_000_000_000_000 {
    seconds = value / 1_000_000_000
    millis = value % 1_000_000_000 / 1_000_000
  } else {
    seconds = value
    millis = 0
  }
  var unix = time_t(seconds + appleEpochOffset)
  var parts = tm()
  gmtime_r(&unix, &parts)
  return String(
    format: "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", Int(parts.tm_year) + 1900,
    Int(parts.tm_mon) + 1, Int(parts.tm_mday), Int(parts.tm_hour), Int(parts.tm_min),
    Int(parts.tm_sec), Int(millis))
}
