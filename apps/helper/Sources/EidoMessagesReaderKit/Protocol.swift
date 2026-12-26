import Foundation

/// The reader's error codes (`messages-reader-response`).
public enum ReaderCode: String, Sendable {
  case invalidRequest = "invalid_request"
  case frameTooLarge = "frame_too_large"
  case notPermitted = "not_permitted"
  case noFullDiskAccess = "no_full_disk_access"
  case schemaMismatch = "schema_mismatch"
  case unavailable

  init(_ error: ChatDBError) {
    switch error {
    case .noFullDiskAccess: self = .noFullDiskAccess
    case .schemaMismatch: self = .schemaMismatch
    case .unavailable: self = .unavailable
    }
  }
}

/// The wire framing: a 4-byte big-endian length, then that many bytes of UTF-8 JSON.
public enum ReaderFrame {
  public static let headerBytes = 4
  /// The largest request body the reader reads; a longer one answers `frame_too_large`.
  public static let requestLimit = 1 << 20
  /// The largest reply body the reader sends; a longer one is replaced by `unavailable`.
  public static let responseLimit = 16 << 20

  public static func encode(_ body: Data) -> Data {
    let count = UInt32(body.count)
    return Data([
      UInt8(count >> 24), UInt8(count >> 16 & 0xff), UInt8(count >> 8 & 0xff), UInt8(count & 0xff),
    ]) + body
  }

  public static func length(_ header: Data) -> Int {
    header.prefix(headerBytes).reduce(0) { $0 << 8 | Int($1) }
  }

  public static func failure(_ code: ReaderCode) -> Data {
    Data("{\"ok\":false,\"code\":\"\(code.rawValue)\"}".utf8)
  }
}

/// One parsed request (`messages-reader-request`).
public enum ReaderRequest: Equatable, Sendable {
  case status
  case doctor
  case conversations
  case sync(chats: [String], cursor: SyncCursor?, limit: Int)
  case present(chats: [String], guids: [String])
  case tail(chat: String, limit: Int)
  case names(handles: [String])
  case askContacts

  /// The owner's own uid may use these, which return no identifiers or text.
  var ownerMayUse: Bool {
    switch self {
    case .status, .doctor, .askContacts: return true
    case .conversations, .sync, .present, .tail, .names: return false
    }
  }

  /// Parses a request body strictly by the schema: an unknown key, a wrong type or a value out
  /// of range is nil.
  public static func parse(_ body: Data) -> ReaderRequest? {
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let op = object["op"] as? String
    else { return nil }
    let keys = Set(object.keys)
    switch op {
    case "status": return keys == ["op"] ? .status : nil
    case "doctor": return keys == ["op"] ? .doctor : nil
    case "conversations": return keys == ["op"] ? .conversations : nil
    case "sync":
      guard keys == ["op", "chats", "cursor", "limit"],
        let chats = guidList(object["chats"], max: WireLimits.requestedChats),
        let limit = integer(object["limit"]), (1...500).contains(limit),
        let cursor = cursor(object["cursor"])
      else { return nil }
      return .sync(chats: chats, cursor: cursor.value, limit: Int(limit))
    case "present":
      guard keys == ["op", "chats", "guids"],
        let chats = guidList(object["chats"], max: WireLimits.requestedChats),
        let guids = guidList(object["guids"], max: 5_000)
      else { return nil }
      return .present(chats: chats, guids: guids)
    case "tail":
      guard keys == ["op", "chat", "limit"], let chat = object["chat"] as? String,
        isWireGUID(chat), let limit = integer(object["limit"]), (1...50).contains(limit)
      else { return nil }
      return .tail(chat: chat, limit: Int(limit))
    case "names":
      guard keys == ["op", "handles"], let handles = handleList(object["handles"]) else {
        return nil
      }
      return .names(handles: handles)
    case "ask_contacts": return keys == ["op"] ? .askContacts : nil
    default: return nil
    }
  }

  /// A non-empty list of wire guids of at most `max` items.
  private static func guidList(_ value: Any?, max: Int) -> [String]? {
    guard let list = value as? [Any], (1...max).contains(list.count) else { return nil }
    let strings = list.compactMap { $0 as? String }
    guard strings.count == list.count, strings.allSatisfy(isWireGUID) else { return nil }
    return strings
  }

  /// A non-empty list of handles within the wire's limits.
  private static func handleList(_ value: Any?) -> [String]? {
    guard let list = value as? [Any], (1...WireLimits.requestedHandles).contains(list.count) else {
      return nil
    }
    let handles = list.compactMap { bounded($0 as? String, WireLimits.handleLength) }
    return handles.count == list.count ? handles : nil
  }

  /// A JSON integer: a number that is not a boolean and has no fractional part.
  static func integer(_ value: Any?) -> Int64? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
      return nil
    }
    let type = String(cString: number.objCType)
    if type == "d" || type == "f" { return Int64(exactly: number.doubleValue) }
    if type == "Q" { return number.uint64Value <= UInt64(Int64.max) ? number.int64Value : nil }
    return number.int64Value
  }

  /// `null`, or a cursor. The outer optional is the parse result.
  private static func cursor(_ value: Any?) -> (value: SyncCursor?, Void)? {
    if value is NSNull { return (nil, ()) }
    guard let object = value as? [String: Any], Set(object.keys) == ["rowid", "changedAt"],
      let rowid = integer(object["rowid"]), rowid >= 0,
      let changedAt = object["changedAt"] as? String, (1...20).contains(changedAt.utf8.count),
      changedAt.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 })
    else { return nil }
    // Twenty digits can exceed Int64; chat.db's dates never do, so a larger value means "after
    // every change" rather than an error.
    let raw = UInt64(changedAt) ?? UInt64.max
    return (SyncCursor(rowid: rowid, changedAt: Int64(clamping: raw)), ())
  }
}

/// Who is at the other end of a connection.
public enum Peer: Sendable {
  /// The gate's uid: every operation.
  case gate
  /// The owner's own uid: `status`, `doctor` and `ask_contacts` only.
  case owner
}

/// Answers one request body. Each request opens chat.db afresh, so a Full Disk Access grant or
/// a Messages update takes effect without a restart.
public final class ReaderHandler: Sendable {
  let databasePath: String
  let buildSHA256: String
  let contacts: ContactsDirectory
  let responseLimit: Int

  public init(
    databasePath: String, buildSHA256: String, contacts: ContactsDirectory,
    responseLimit: Int = ReaderFrame.responseLimit
  ) {
    self.databasePath = databasePath
    self.buildSHA256 = buildSHA256
    self.contacts = contacts
    self.responseLimit = responseLimit
  }

  public func handle(_ body: Data, peer: Peer) -> Data {
    guard let request = ReaderRequest.parse(body) else {
      return ReaderFrame.failure(.invalidRequest)
    }
    guard peer == .gate || request.ownerMayUse else { return ReaderFrame.failure(.notPermitted) }
    do {
      return try answer(request)
    } catch let error as ChatDBError {
      return ReaderFrame.failure(ReaderCode(error))
    } catch {
      return ReaderFrame.failure(.unavailable)
    }
  }

  private func answer(_ request: ReaderRequest) throws -> Data {
    switch request {
    case .status:
      return try success(
        Status(
          buildSha256: buildSHA256, fullDiskAccess: ChatDB.readable(path: databasePath),
          contacts: contacts.access()))
    case .doctor:
      do {
        let counts = try ChatDB(path: databasePath).counts()
        return try success(
          Doctor(fullDiskAccess: true, counts: counts, contacts: contacts.access()))
      } catch ChatDBError.noFullDiskAccess {
        return try success(
          Doctor(fullDiskAccess: false, counts: nil, contacts: contacts.access()))
      }
    case .conversations:
      return try success(Conversations(conversations: try ChatDB(path: databasePath).conversations()))
    case .sync(let chats, let cursor, let limit):
      let db = try ChatDB(path: databasePath)
      // A page of long messages can pass the reply limit; a smaller page always makes progress.
      var size = limit
      while true {
        let reply = try success(try db.sync(chats: chats, cursor: cursor, limit: size))
        if reply.count <= responseLimit || size == 1 { return reply }
        size = max(1, size / 2)
      }
    case .tail(let chat, let limit):
      return try success(Tail(messages: try ChatDB(path: databasePath).tail(chat: chat, limit: limit)))
    case .present(let chats, let guids):
      return try success(Present(present: try ChatDB(path: databasePath).present(chats: chats, guids: guids)))
    case .names(let handles):
      let (access, names) = try contacts.names(of: handles)
      return try success(Names(contacts: access, names: names))
    case .askContacts:
      return try success(AskedContacts(contacts: contacts.ask()))
    }
  }

  private func success<Result: Encodable>(_ result: Result) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    return try encoder.encode(Envelope(result: result))
  }
}

private struct Envelope<Result: Encodable>: Encodable {
  let ok = true
  let result: Result
}

private struct Status: Encodable {
  let buildSha256: String
  let fullDiskAccess: Bool
  let contacts: ContactsAccess
}

private struct Doctor: Encodable {
  let fullDiskAccess: Bool
  let counts: RowCounts?
  let contacts: ContactsAccess

  enum CodingKeys: String, CodingKey { case fullDiskAccess, counts, contacts }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(fullDiskAccess, forKey: .fullDiskAccess)
    // Required and nullable: written as null, not left out.
    try container.encode(counts, forKey: .counts)
    try container.encode(contacts, forKey: .contacts)
  }
}

private struct Conversations: Encodable {
  let conversations: [Conversation]
}

private struct Tail: Encodable {
  let messages: [Message]
}

private struct Present: Encodable {
  let present: [String]
}

private struct Names: Encodable {
  let contacts: ContactsAccess
  let names: [NamedHandle]
}

private struct AskedContacts: Encodable {
  let contacts: ContactsAccess
}
