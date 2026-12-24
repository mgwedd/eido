import CryptoKit
import Foundation
import XCTest

@testable import EidoMessagesReaderKit

let directChat = "iMessage;-;alex@example.invalid"
let groupChat = "iMessage;+;chat100000000000000001"
let smsChat = "SMS;-;+15550102"
let quietChat = "iMessage;+;chat100000000000000002"

/// The standard fixture: three handles, four chats, and one message row of every kind the reader
/// must tell apart.
func standardFixture() throws -> FixtureDB {
  let db = try FixtureDB()
  let alex = try db.handle("alex@example.invalid")
  let pat = try db.handle("+15550101")
  let sam = try db.handle("sam@example.invalid")
  let direct = try db.chat(directChat, style: 45, handles: [alex])
  let group = try db.chat(groupChat, style: 43, name: "Hiking crew", handles: [alex, pat, sam])
  let sms = try db.chat(smsChat, style: 45, service: "SMS", handles: [pat])
  // A chat whose style is neither 43 nor 45: two participants make it a group.
  try db.chat(quietChat, style: 0, handles: [pat, sam])

  // 1: plain text from Alex.
  try db.message("msg-0001", chat: direct, at: 0, ["text": "Lorem ipsum dolor", "handle_id": alex])
  // 2: text NULL, body only in attributedBody, sent by the owner.
  try db.message(
    "msg-0002", chat: direct, at: 10,
    ["text": nil, "attributedBody": typedStream("Sit amet from the body"), "is_from_me": 1])
  // 3: text NULL and no body or attachment: nothing to return.
  try db.message("msg-0003", chat: direct, at: 20, ["text": nil, "handle_id": alex])
  // 4: edited; text holds the current version.
  try db.message(
    "msg-0004", chat: direct, at: 30,
    ["text": "Consectetur edited", "handle_id": alex, "date_edited": appleNanos(100)])
  // 5: unsent: the body is gone, date_retracted is set and the summary lists the retracted part.
  try db.message(
    "msg-0005", chat: direct, at: 40,
    [
      "text": nil, "is_from_me": 1, "date_retracted": appleNanos(110),
      "message_summary_info": try summaryInfo(["rp": [0], "ec": [String: Any]()]),
    ])
  // 6: group message from Pat, a reply in the thread started by message 1.
  try db.message(
    "msg-0006", chat: group, at: 50,
    ["text": "Group hello", "handle_id": pat, "thread_originator_guid": "msg-0001"])
  // 7: attachment only: the photo is returned, the hidden one is not.
  let photo = try db.message(
    "msg-0007", chat: group, at: 60, ["text": "\u{FFFC}", "handle_id": sam])
  try db.attachment(on: photo, name: "IMG_0001.jpeg", mime: "image/jpeg", bytes: 2048)
  try db.attachment(on: photo, name: "preview.png", mime: "image/png", bytes: 10, hidden: true)
  // 8: a sticker alone: nothing to return.
  let sticker = try db.message(
    "msg-0008", chat: group, at: 70, ["text": "\u{FFFC}", "handle_id": sam])
  try db.attachment(on: sticker, name: "sticker.heic", mime: "image/heic", bytes: 512, sticker: true)
  // 9: a tapback on message 6.
  try db.message(
    "msg-0009", chat: group, at: 80,
    [
      "text": "Loved \u{201C}Group hello\u{201D}", "handle_id": alex,
      "associated_message_type": 2000, "associated_message_guid": "p:0/msg-0006",
    ])
  // 10: in Recently Deleted: linked only through chat_recoverable_message_join.
  let deleted = try db.message(
    "msg-0010", chat: nil, at: 90, ["text": "Deleted lorem", "handle_id": alex])
  try db.insert(
    "chat_recoverable_message_join",
    ["chat_id": direct, "message_id": deleted, "delete_date": appleNanos(95)])
  // 11: a one-time code.
  try db.message(
    "msg-0011", chat: direct, at: 100,
    ["text": "Your verification code is 482913", "handle_id": alex])
  // 12: a system row (group renamed).
  try db.message(
    "msg-0012", chat: group, at: 105,
    ["text": nil, "item_type": 2, "group_title": "Hiking crew", "handle_id": pat])
  // 13: in a chat the sync below does not ask for.
  try db.message(
    "msg-0013", chat: sms, at: 106, ["text": "SMS lorem", "handle_id": pat, "service": "SMS"])
  return db
}

/// The guids of the messages in a sync page.
func guids(_ page: SyncPage) -> [String] { page.messages.map(\.guid) }

final class ChatDBSyncTests: XCTestCase {
  func testFirstSyncReturnsEachKindOfRowAsTheSchemaShapesIt() throws {
    let fixture = try standardFixture()
    let page = try ChatDB(path: fixture.path).sync(
      chats: [directChat, groupChat], cursor: nil, limit: 50)
    XCTAssertEqual(
      guids(page),
      ["msg-0001", "msg-0002", "msg-0004", "msg-0005", "msg-0006", "msg-0007", "msg-0011"])
    let byGuid = Dictionary(uniqueKeysWithValues: page.messages.map { ($0.guid, $0) })

    let first = try XCTUnwrap(byGuid["msg-0001"])
    XCTAssertEqual(first.content, .text("Lorem ipsum dolor"))
    XCTAssertEqual(first.sender, "alex@example.invalid")
    XCTAssertEqual(first.chat, directChat)
    XCTAssertEqual(first.service, "iMessage")
    XCTAssertFalse(first.fromMe)
    XCTAssertEqual(first.sentAt, "2023-03-08T20:26:40.000Z")
    XCTAssertNil(first.editedAt)

    let archived = try XCTUnwrap(byGuid["msg-0002"])
    XCTAssertEqual(archived.content, .text("Sit amet from the body"))
    XCTAssertTrue(archived.fromMe)
    XCTAssertNil(archived.sender)

    let edited = try XCTUnwrap(byGuid["msg-0004"])
    XCTAssertEqual(edited.content, .text("Consectetur edited"))
    XCTAssertEqual(edited.editedAt, "2023-03-08T20:28:20.000Z")

    XCTAssertEqual(byGuid["msg-0005"]?.content, .unsent)

    let reply = try XCTUnwrap(byGuid["msg-0006"])
    XCTAssertEqual(reply.chat, groupChat)
    XCTAssertEqual(reply.sender, "+15550101")
    XCTAssertEqual(reply.replyTo, "msg-0001")

    let photo = try XCTUnwrap(byGuid["msg-0007"])
    XCTAssertEqual(photo.content, MessageContent.none)
    XCTAssertEqual(
      photo.attachments, [AttachmentInfo(name: "IMG_0001.jpeg", mime: "image/jpeg", bytes: 2048)])

    XCTAssertEqual(byGuid["msg-0011"]?.content, .redacted)

    // The cursor passes the last row read (12, a system row) and the latest change (message 5).
    XCTAssertEqual(page.nextCursor, SyncCursor(rowid: 12, changedAt: appleNanos(110)))
    XCTAssertFalse(page.more)
  }

  func testOnlyTheRequestedChatsAreRead() throws {
    let fixture = try standardFixture()
    let page = try ChatDB(path: fixture.path).sync(chats: [smsChat], cursor: nil, limit: 50)
    XCTAssertEqual(guids(page), ["msg-0013"])
    XCTAssertEqual(page.messages.first?.service, "SMS")
    XCTAssertEqual(page.nextCursor.rowid, 13)
  }

  func testIncrementalSyncReturnsEditsUnsendsAndNewRows() throws {
    let fixture = try standardFixture()
    let db = try ChatDB(path: fixture.path)
    let chats = [directChat, groupChat]
    let first = try db.sync(chats: chats, cursor: nil, limit: 50)

    // Written while the reader's file is open, through Messages' own WAL.
    try fixture.exec(
      "UPDATE message SET text = 'Lorem edited', date_edited = \(appleNanos(200)) WHERE guid = 'msg-0001'")
    try fixture.exec(
      "UPDATE message SET text = NULL, date_retracted = \(appleNanos(210)) WHERE guid = 'msg-0002'")
    try fixture.message("msg-0014", chat: 2, at: 220, ["text": "Fresh lorem", "handle_id": 2])
    XCTAssertGreaterThan(
      (try FileManager.default.attributesOfItem(atPath: fixture.path + "-wal")[.size] as? Int) ?? 0, 0)

    let second = try db.sync(chats: chats, cursor: first.nextCursor, limit: 50)
    // Messages 4 and 5 are repeats: their changes are within ten minutes before the cursor.
    XCTAssertEqual(guids(second), ["msg-0001", "msg-0002", "msg-0004", "msg-0005", "msg-0014"])
    XCTAssertEqual(second.messages[0].content, .text("Lorem edited"))
    XCTAssertEqual(second.messages[0].editedAt, "2023-03-08T20:30:00.000Z")
    XCTAssertEqual(second.messages[1].content, .unsent)
    XCTAssertEqual(second.nextCursor, SyncCursor(rowid: 14, changedAt: appleNanos(210)))
    XCTAssertFalse(second.more)

    // Nothing new: only the changes of the last minutes come again, and the cursor stays.
    let third = try db.sync(chats: chats, cursor: second.nextCursor, limit: 50)
    XCTAssertEqual(guids(third), ["msg-0001", "msg-0002", "msg-0004", "msg-0005"])
    XCTAssertEqual(third.nextCursor, second.nextCursor)
    XCTAssertFalse(third.more)
  }

  func testAChangeThatArrivesLateIsReturnedAlthoughTheCursorIsPastIt() throws {
    let fixture = try FixtureDB()
    let chat = try fixture.chat(directChat, style: 45, handles: [])
    for index in 1...3 {
      try fixture.message("late-\(index)", chat: chat, at: Int64(index), ["text": "Lorem"])
    }
    let cursor = SyncCursor(rowid: 3, changedAt: appleNanos(1_000))
    let db = try ChatDB(path: fixture.path)
    XCTAssertEqual(guids(try db.sync(chats: [directChat], cursor: cursor, limit: 10)), [])

    try fixture.exec(
      "UPDATE message SET text = NULL, date_retracted = \(appleNanos(401)) WHERE guid = 'late-1'")
    try fixture.exec(
      "UPDATE message SET text = 'Older', date_edited = \(appleNanos(400)) WHERE guid = 'late-2'")
    let page = try db.sync(chats: [directChat], cursor: cursor, limit: 10)
    XCTAssertEqual(guids(page), ["late-1"])
    XCTAssertEqual(page.messages.first?.content, .unsent)
    XCTAssertEqual(page.nextCursor, cursor)
    XCTAssertFalse(page.more)
  }

  func testRepeatedChangesNeverHoldUpTheSync() throws {
    let fixture = try FixtureDB()
    let chat = try fixture.chat(directChat, style: 45, handles: [])
    for index in 1...6 {
      try fixture.message(
        "seen-\(index)", chat: chat, at: Int64(index),
        ["text": "Lorem", "date_edited": appleNanos(Int64(100 + index))])
    }
    for index in 7...9 {
      try fixture.message("new-\(index)", chat: chat, at: Int64(index), ["text": "Ipsum"])
    }
    let db = try ChatDB(path: fixture.path)
    let start = SyncCursor(rowid: 6, changedAt: appleNanos(106))
    // More repeats than a page holds: the new messages come first, and repeats fill what is left.
    let first = try db.sync(chats: [directChat], cursor: start, limit: 2)
    XCTAssertEqual(guids(first), ["new-7", "new-8"])
    XCTAssertTrue(first.more)
    let second = try db.sync(chats: [directChat], cursor: first.nextCursor, limit: 2)
    XCTAssertEqual(guids(second), ["seen-6", "new-9"])
    XCTAssertEqual(second.nextCursor, SyncCursor(rowid: 9, changedAt: appleNanos(106)))
    XCTAssertFalse(second.more)
  }

  func testSmallPagesReturnEveryMessageOnceAndEnd() throws {
    let fixture = try standardFixture()
    let db = try ChatDB(path: fixture.path)
    var cursor: SyncCursor?
    var seen: [String] = []
    var pages = 0
    repeat {
      let page = try db.sync(chats: [directChat, groupChat], cursor: cursor, limit: 2)
      XCTAssertLessThanOrEqual(page.messages.count, 2)
      seen += guids(page)
      cursor = page.nextCursor
      pages += 1
      if !page.more { break }
    } while pages < 20
    // The last page has room for one repeat, the latest change.
    XCTAssertEqual(
      seen,
      ["msg-0001", "msg-0002", "msg-0004", "msg-0005", "msg-0006", "msg-0007", "msg-0011", "msg-0005"])
    // Eleven rows at two per page, the last page reporting no more.
    XCTAssertEqual(pages, 6)
  }

  func testAPageOfEditsDoesNotEndInsideARunOfEqualChangeTimes() throws {
    let fixture = try FixtureDB()
    let alex = try fixture.handle("alex@example.invalid")
    let chat = try fixture.chat(directChat, style: 45, handles: [alex])
    try fixture.message("edit-1", chat: chat, at: 0, ["text": "A", "date_edited": appleNanos(5)])
    try fixture.message("edit-2", chat: chat, at: 1, ["text": "B", "date_edited": appleNanos(6)])
    try fixture.message("edit-3", chat: chat, at: 2, ["text": "C", "date_edited": appleNanos(6)])
    let db = try ChatDB(path: fixture.path)
    let start = SyncCursor(rowid: 3, changedAt: 0)

    let first = try db.sync(chats: [directChat], cursor: start, limit: 2)
    // edit-2 and edit-3 share a change time and only one would fit: both wait for the next page.
    XCTAssertEqual(guids(first), ["edit-1"])
    XCTAssertEqual(first.nextCursor, SyncCursor(rowid: 3, changedAt: appleNanos(5)))
    XCTAssertTrue(first.more)

    let second = try db.sync(chats: [directChat], cursor: first.nextCursor, limit: 2)
    XCTAssertEqual(guids(second), ["edit-2", "edit-3"])
    XCTAssertEqual(second.nextCursor, SyncCursor(rowid: 3, changedAt: appleNanos(6)))
    XCTAssertFalse(second.more)
  }

  func testRecentlyDeletedAndUnrequestedRowsAreNeverReturned() throws {
    let fixture = try standardFixture()
    let all = try ChatDB(path: fixture.path).sync(
      chats: [directChat, groupChat, smsChat, quietChat], cursor: nil, limit: 500)
    XCTAssertFalse(guids(all).contains("msg-0010"))
    XCTAssertFalse(guids(all).contains("msg-0009"))
    XCTAssertFalse(guids(all).contains("msg-0012"))
    XCTAssertFalse(guids(all).contains("msg-0008"))
    XCTAssertFalse(guids(all).contains("msg-0003"))
  }

  func testAMessageInTwoRequestedChatsIsReturnedOnceUnderTheFirstChat() throws {
    let fixture = try FixtureDB()
    let alex = try fixture.handle("alex@example.invalid")
    let first = try fixture.chat(directChat, style: 45, handles: [alex])
    let second = try fixture.chat(groupChat, style: 43, handles: [alex])
    let shared = try fixture.message("shared-1", chat: second, at: 0, ["text": "Both"])
    try fixture.insert("chat_message_join", ["chat_id": first, "message_id": shared])
    let page = try ChatDB(path: fixture.path).sync(
      chats: [groupChat, directChat], cursor: nil, limit: 10)
    XCTAssertEqual(page.messages.map(\.chat), [directChat])
  }

  func testLongBodiesAreCutToTheWireLimitAndMarkersRemoved() throws {
    let fixture = try FixtureDB()
    let alex = try fixture.handle("alex@example.invalid")
    let chat = try fixture.chat(directChat, style: 45, handles: [alex])
    try fixture.message(
      "long-1", chat: chat, at: 0, ["text": String(repeating: "é", count: 100_010)])
    try fixture.message(
      "marker-1", chat: chat, at: 1, ["text": "\u{FFFC} Lorem with attachment \u{FFFD}"])
    let page = try ChatDB(path: fixture.path).sync(chats: [directChat], cursor: nil, limit: 10)
    XCTAssertEqual(
      page.messages.first?.content, .text(String(repeating: "é", count: 100_000)))
    XCTAssertEqual(page.messages.last?.content, .text("Lorem with attachment"))
  }

  func testABodyIsReadFromTheArchiveWhenTheTextShowsNothing() throws {
    let fixture = try FixtureDB()
    let chat = try fixture.chat(directChat, style: 45, handles: [])
    for (index, text) in ["", " \u{FFFC}"].enumerated() {
      try fixture.message(
        "archived-\(index)", chat: chat, at: Int64(index),
        ["text": text, "attributedBody": typedStream("Lorem \(index)")])
    }
    let page = try ChatDB(path: fixture.path).sync(chats: [directChat], cursor: nil, limit: 10)
    XCTAssertEqual(page.messages.map(\.content), [.text("Lorem 0"), .text("Lorem 1")])
  }

  func testAJoinRowWithoutItsMessageDoesNotEndTheSyncEarly() throws {
    let fixture = try FixtureDB()
    let chat = try fixture.chat(directChat, style: 45, handles: [])
    try fixture.message("kept-1", chat: chat, at: 0, ["text": "Lorem"])
    try fixture.insert("chat_message_join", ["chat_id": chat, "message_id": Int64(2)])
    try fixture.insert(
      "message", ["ROWID": Int64(3), "guid": "kept-3", "text": "Ipsum", "date": appleNanos(1)])
    try fixture.insert("chat_message_join", ["chat_id": chat, "message_id": Int64(3)])
    let db = try ChatDB(path: fixture.path)
    let first = try db.sync(chats: [directChat], cursor: nil, limit: 2)
    XCTAssertEqual(guids(first), ["kept-1"])
    XCTAssertTrue(first.more)
    let second = try db.sync(chats: [directChat], cursor: first.nextCursor, limit: 2)
    XCTAssertEqual(guids(second), ["kept-3"])
    XCTAssertFalse(second.more)
  }

  func testUnsentWithoutRetractionDateIsReadFromTheSummaryInfo() throws {
    let fixture = try FixtureDB()
    let alex = try fixture.handle("alex@example.invalid")
    let chat = try fixture.chat(directChat, style: 45, handles: [alex])
    let unsent = try fixture.message(
      "unsent-1", chat: chat, at: 0,
      ["text": nil, "message_summary_info": try summaryInfo(["rp": [0]])])
    try fixture.attachment(on: unsent, name: "IMG_0002.jpeg", mime: "image/jpeg", bytes: 99)
    // An empty rp list means nothing was retracted: with no body or attachment it is dropped.
    try fixture.message(
      "plain-1", chat: chat, at: 1, ["text": nil, "message_summary_info": try summaryInfo(["rp": []])])
    let page = try ChatDB(path: fixture.path).sync(chats: [directChat], cursor: nil, limit: 10)
    XCTAssertEqual(guids(page), ["unsent-1"])
    XCTAssertEqual(page.messages[0].content, .unsent)
    XCTAssertEqual(page.messages[0].attachments, [])
  }

  func testUnsentTextDoesNotComeBackFromTheArchive() throws {
    let fixture = try FixtureDB()
    let chat = try fixture.chat(directChat, style: 45, handles: [])
    let archived = typedStream("Lorem unsent")
    let retracted = try summaryInfo(["rp": [0]])
    let rows: [(guid: String, fields: [String: Any?], content: MessageContent)] = [
      (
        "empty-unsent", ["text": "", "attributedBody": archived, "message_summary_info": retracted],
        .unsent
      ),
      (
        "null-unsent", ["text": nil, "attributedBody": archived, "message_summary_info": retracted],
        .unsent
      ),
      (
        "dated-unsent",
        ["text": "", "attributedBody": archived, "date_retracted": appleNanos(9)], .unsent
      ),
      ("empty-kept", ["text": "", "attributedBody": archived], .text("Lorem unsent")),
      // One part of several was unsent, and `text` holds the rest.
      (
        "part-unsent",
        ["text": "Ipsum", "attributedBody": archived, "message_summary_info": retracted],
        .text("Ipsum")
      ),
    ]
    for (index, row) in rows.enumerated() {
      try fixture.message(row.guid, chat: chat, at: Int64(index), row.fields)
    }
    let page = try ChatDB(path: fixture.path).sync(chats: [directChat], cursor: nil, limit: 10)
    XCTAssertEqual(guids(page), rows.map { $0.guid })
    XCTAssertEqual(page.messages.map(\.content), rows.map { $0.content })
  }
}

final class ChatDBTailTests: XCTestCase {
  func testTheNewestMessagesOfOneChatComeNewestFirstAndOnlyThatChat() throws {
    let fixture = try standardFixture()
    let tail = try ChatDB(path: fixture.path).tail(chat: directChat, limit: 3)
    // The direct chat has messages 1, 2, 4, 5 and 11 to return (3 is empty, 10 is deleted).
    XCTAssertEqual(tail.map(\.guid), ["msg-0011", "msg-0005", "msg-0004"])
    XCTAssertEqual(Set(tail.map(\.chat)), [directChat])
  }

  func testALimitAboveTheRowsReturnsEveryReturnableMessage() throws {
    let fixture = try standardFixture()
    let tail = try ChatDB(path: fixture.path).tail(chat: directChat, limit: 50)
    XCTAssertEqual(
      tail.map(\.guid), ["msg-0011", "msg-0005", "msg-0004", "msg-0002", "msg-0001"])
  }

  func testAChatWithNoMessagesIsEmpty() throws {
    let fixture = try standardFixture()
    XCTAssertEqual(try ChatDB(path: fixture.path).tail(chat: quietChat, limit: 5), [])
  }

  func testDeliveryIsOnlyForMessagesTheOwnerSentAndAnErrorWinsOverSent() throws {
    let db = try FixtureDB()
    let alex = try db.handle("alex@example.invalid")
    let direct = try db.chat(directChat, style: 45, handles: [alex])
    // Newest last: a received message, then four of the owner's.
    try db.message("in-0001", chat: direct, at: 0, ["text": "lorem", "handle_id": alex, "is_sent": 1])
    try db.message("out-pending", chat: direct, at: 10, ["text": "ipsum", "is_from_me": 1])
    try db.message(
      "out-sent", chat: direct, at: 20, ["text": "dolor", "is_from_me": 1, "is_sent": 1])
    try db.message(
      "out-failed", chat: direct, at: 30, ["text": "sit", "is_from_me": 1, "error": 22])
    try db.message(
      "out-failed-after-sent", chat: direct, at: 40,
      ["text": "amet", "is_from_me": 1, "is_sent": 1, "error": 4])
    let tail = try ChatDB(path: db.path).tail(chat: directChat, limit: 10)
    let delivery = Dictionary(uniqueKeysWithValues: tail.map { ($0.guid, $0.delivery ?? "none") })
    XCTAssertEqual(delivery["in-0001"], "none")
    XCTAssertEqual(delivery["out-pending"], "none")
    XCTAssertEqual(delivery["out-sent"], "sent")
    XCTAssertEqual(delivery["out-failed"], "failed")
    XCTAssertEqual(delivery["out-failed-after-sent"], "failed")
  }

  func testAMissingDeliveryColumnIsASchemaMismatch() throws {
    let fixture = try FixtureDB(omitting: "message.is_sent")
    XCTAssertThrowsError(try ChatDB(path: fixture.path).tail(chat: directChat, limit: 1))
  }
}

final class ChatDBReadTests: XCTestCase {
  func testConversationsListMetadataNewestFirst() throws {
    let fixture = try standardFixture()
    let conversations = try ChatDB(path: fixture.path).conversations()
    XCTAssertEqual(
      conversations,
      [
        Conversation(
          guid: smsChat, service: "SMS", style: "direct", displayName: nil,
          participants: ["+15550101"], lastMessageAt: "2023-03-08T20:28:26.000Z",
          writtenTo: false),
        Conversation(
          guid: groupChat, service: "iMessage", style: "group", displayName: "Hiking crew",
          participants: ["alex@example.invalid", "+15550101", "sam@example.invalid"],
          lastMessageAt: "2023-03-08T20:28:25.000Z", writtenTo: false),
        Conversation(
          guid: directChat, service: "iMessage", style: "direct", displayName: nil,
          participants: ["alex@example.invalid"], lastMessageAt: "2023-03-08T20:28:20.000Z",
          writtenTo: true),
        Conversation(
          guid: quietChat, service: "iMessage", style: "group", displayName: nil,
          participants: ["+15550101", "sam@example.invalid"], lastMessageAt: nil,
          writtenTo: false),
      ])
  }

  func testWrittenToNeedsARealMessageFromTheOwner() throws {
    let fixture = try FixtureDB()
    let alex = try fixture.handle("alex@example.invalid")
    let kinds: [(name: String, fields: [String: Any?], written: Bool)] = [
      ("real", ["text": "Lorem", "is_from_me": 1], true),
      ("received", ["text": "Lorem", "handle_id": alex], false),
      ("tapback", ["text": "Liked", "is_from_me": 1, "associated_message_type": 2001], false),
      ("rename", ["text": nil, "is_from_me": 1, "item_type": 2], false),
      ("system", ["text": "Lorem", "is_from_me": 1, "is_system_message": 1], false),
    ]
    for (index, kind) in kinds.enumerated() {
      let chat = try fixture.chat(kind.name, style: 45, handles: [alex])
      // A later received message: the owner's need not be the newest.
      try fixture.message("mine-\(index)", chat: chat, at: 0, kind.fields)
      try fixture.message("theirs-\(index)", chat: chat, at: 1, ["text": "Ipsum", "handle_id": alex])
    }
    let written = try ChatDB(path: fixture.path).conversations().filter(\.writtenTo).map(\.guid)
    XCTAssertEqual(written, kinds.filter { $0.written }.map { $0.name })
  }

  func testTheLastMessageTimeDoesNotNeedMessagesCopyOfIt() throws {
    // Without the column, and with copies that were never filled in.
    for omitting in ["chat_message_join.message_date", nil] {
      let fixture = try FixtureDB(omitting: omitting)
      let chat = try fixture.chat(directChat, style: 45, handles: [])
      for (guid, seconds) in [("newer", Int64(60)), ("older", Int64(0))] {
        let message = try fixture.message(guid, chat: nil, at: seconds, ["text": "Lorem"])
        try fixture.insert("chat_message_join", ["chat_id": chat, "message_id": message])
      }
      XCTAssertEqual(
        try ChatDB(path: fixture.path).conversations().map(\.lastMessageAt),
        ["2023-03-08T20:27:40.000Z"], omitting ?? "zero")
    }
  }

  func testAChatForAnyServiceHasOneParticipantAndTheNewestMessagesService() throws {
    let fixture = try FixtureDB()
    let imessage = try fixture.handle("+15555550101", service: "iMessage")
    let sms = try fixture.handle("+15555550101", service: "SMS")
    let chat = try fixture.chat(
      "any;-;+15555550101", style: 45, service: "any", handles: [imessage, sms])
    try fixture.message("any-1", chat: chat, at: 0, ["text": "Lorem", "handle_id": imessage])
    try fixture.message(
      "any-2", chat: chat, at: 1, ["text": "Ipsum", "handle_id": sms, "service": "RCS"])
    let conversations = try ChatDB(path: fixture.path).conversations()
    XCTAssertEqual(conversations.map(\.participants), [["+15555550101"]])
    XCTAssertEqual(conversations.map(\.service), ["RCS"])
    XCTAssertEqual(conversations.map(\.style), ["direct"])
  }

  func testPresentKeepsOnlyGuidsStillJoinedToARequestedChat() throws {
    let fixture = try standardFixture()
    let db = try ChatDB(path: fixture.path)
    let asked = ["msg-0006", "msg-0001", "msg-0013", "msg-0010", "msg-0001", "msg-9999"]
    XCTAssertEqual(
      try db.present(chats: [directChat, groupChat], guids: asked), ["msg-0006", "msg-0001"])
    // Moved to Recently Deleted: Messages removes the chat_message_join row.
    try fixture.exec(
      "DELETE FROM chat_message_join WHERE message_id = (SELECT ROWID FROM message WHERE guid = 'msg-0006')")
    XCTAssertEqual(try db.present(chats: [directChat, groupChat], guids: asked), ["msg-0001"])
  }

  func testPresentHandlesMoreGuidsThanOneQueryChunk() throws {
    let fixture = try standardFixture()
    let asked = (0..<1_200).map { "missing-\($0)" } + ["msg-0011"]
    XCTAssertEqual(
      try ChatDB(path: fixture.path).present(chats: [directChat], guids: asked), ["msg-0011"])
  }

  func testDoctorCountsRows() throws {
    let fixture = try standardFixture()
    XCTAssertEqual(
      try ChatDB(path: fixture.path).counts(),
      RowCounts(chats: 4, messages: 13, handles: 3, attachments: 3))
  }

  func testAMissingColumnIsASchemaMismatch() throws {
    for column in ["message.date_edited", "message.attributedBody", "attachment.hide_attachment",
      "message.thread_originator_guid", "chat.style"]
    {
      let fixture = try FixtureDB(omitting: column)
      XCTAssertThrowsError(try ChatDB(path: fixture.path), column) {
        XCTAssertEqual($0 as? ChatDBError, .schemaMismatch, column)
      }
    }
  }

  func testAMissingRecoverableJoinIsNotRequired() throws {
    let fixture = try FixtureDB()
    try fixture.exec("DROP TABLE chat_recoverable_message_join")
    XCTAssertNoThrow(try ChatDB(path: fixture.path))
  }

  func testAnUnreadableFileIsNoFullDiskAccessAndAMissingOneUnavailable() throws {
    let fixture = try standardFixture()
    XCTAssertEqual(chmod(fixture.path, 0), 0)
    defer { chmod(fixture.path, 0o644) }
    XCTAssertThrowsError(try ChatDB(path: fixture.path)) {
      XCTAssertEqual($0 as? ChatDBError, .noFullDiskAccess)
    }
    XCTAssertThrowsError(try ChatDB(path: fixture.directory + "/absent.db")) {
      XCTAssertEqual($0 as? ChatDBError, .unavailable)
    }
  }

  func testAFileThatIsNoDatabaseIsUnavailable() throws {
    let fixture = try FixtureDB()
    let path = fixture.directory + "/other.db"
    try Data(repeating: 0x41, count: 8_192).write(to: URL(fileURLWithPath: path))
    XCTAssertThrowsError(try ChatDB(path: path)) {
      XCTAssertEqual($0 as? ChatDBError, .unavailable)
    }
  }

  func testTheConnectionRefusesWritesAndTheFilesAreUnchanged() throws {
    let fixture = try standardFixture()
    func digest(_ path: String) throws -> String {
      SHA256.hash(data: try Data(contentsOf: URL(fileURLWithPath: path))).description
    }
    let before = try [digest(fixture.path), digest(fixture.path + "-wal")]
    let chatDB = try ChatDB(path: fixture.path)
    _ = try chatDB.sync(chats: [directChat, groupChat], cursor: nil, limit: 500)
    _ = try chatDB.conversations()
    _ = try chatDB.present(chats: [directChat], guids: ["msg-0001"])
    _ = try chatDB.counts()
    XCTAssertThrowsError(try chatDB.db.rows("DELETE FROM message") { _ in 0 })
    XCTAssertEqual(try [digest(fixture.path), digest(fixture.path + "-wal")], before)
  }
}

final class ConversionTests: XCTestCase {
  func testDatesAreISO8601UTCFromNanosecondsOrSeconds() {
    XCTAssertEqual(isoDate(appleNanos(0)), "2023-03-08T20:26:40.000Z")
    XCTAssertEqual(isoDate(appleNanos(0) + 123_456_789), "2023-03-08T20:26:40.123Z")
    // Before macOS 10.13 chat.db stored seconds.
    XCTAssertEqual(isoDate(700_000_060), "2023-03-08T20:27:40.000Z")
    XCTAssertEqual(isoDate(0), "2001-01-01T00:00:00.000Z")
    XCTAssertEqual(isoDate(-5), "2001-01-01T00:00:00.000Z")
  }

  func testServicesOutsideTheSchemaAreOther() {
    XCTAssertEqual(wireService("iMessage"), "iMessage")
    XCTAssertEqual(wireService("RCS"), "RCS")
    XCTAssertEqual(wireService("iMessageLite"), "other")
    XCTAssertEqual(wireService(nil), "other")
  }

  func testWireGuidsArePrintableASCIIWithinTheLimit() {
    XCTAssertTrue(isWireGUID("iMessage;-;alex@example.invalid"))
    XCTAssertFalse(isWireGUID("has space"))
    XCTAssertFalse(isWireGUID(""))
    XCTAssertFalse(isWireGUID("é"))
    XCTAssertFalse(isWireGUID(String(repeating: "a", count: 257)))
  }
}
