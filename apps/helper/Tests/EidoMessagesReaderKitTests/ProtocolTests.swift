import Foundation
import XCTest

@testable import EidoMessagesReaderKit

func parse(_ json: String) -> ReaderRequest? { ReaderRequest.parse(Data(json.utf8)) }

final class RequestParseTests: XCTestCase {
  func testWellFormedRequestsParse() {
    XCTAssertEqual(parse(#"{"op":"status"}"#), .status)
    XCTAssertEqual(parse(#"{"op":"doctor"}"#), .doctor)
    XCTAssertEqual(parse(#"{"op":"conversations"}"#), .conversations)
    XCTAssertEqual(
      parse(#"{"op":"sync","chats":["c1","c2"],"cursor":null,"limit":500}"#),
      .sync(chats: ["c1", "c2"], cursor: nil, limit: 500))
    XCTAssertEqual(
      parse(#"{"op":"sync","chats":["c1"],"cursor":{"rowid":7,"changedAt":"700000110000000000"},"limit":1.0}"#),
      .sync(chats: ["c1"], cursor: SyncCursor(rowid: 7, changedAt: 700_000_110_000_000_000), limit: 1))
    // Twenty digits pass Int64: the cursor means "after every change".
    XCTAssertEqual(
      parse(#"{"op":"sync","chats":["c1"],"cursor":{"rowid":0,"changedAt":"99999999999999999999"},"limit":5}"#),
      .sync(chats: ["c1"], cursor: SyncCursor(rowid: 0, changedAt: Int64.max), limit: 5))
    XCTAssertEqual(
      parse(#"{"op":"present","chats":["c1"],"guids":["g1","g2"]}"#),
      .present(chats: ["c1"], guids: ["g1", "g2"]))
    XCTAssertEqual(parse(#"{"op":"tail","chat":"c1","limit":50}"#), .tail(chat: "c1", limit: 50))
    XCTAssertEqual(parse(#"{"op":"tail","chat":"c1","limit":1}"#), .tail(chat: "c1", limit: 1))
    XCTAssertEqual(
      parse(#"{"op":"names","handles":["+15555550101","sam@example.org"]}"#),
      .names(handles: ["+15555550101", "sam@example.org"]))
    XCTAssertEqual(parse(#"{"op":"ask_contacts"}"#), .askContacts)
  }

  func testMalformedRequestsAreRejected() {
    let rejected = [
      "not json", "[]", #"{"op":"drop"}"#, #"{"op":"status","extra":1}"#, #"{"op":7}"#,
      #"{"op":"sync","chats":["c1"],"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":null,"limit":0}"#,
      #"{"op":"sync","chats":["c1"],"cursor":null,"limit":501}"#,
      #"{"op":"sync","chats":["c1"],"cursor":null,"limit":2.5}"#,
      #"{"op":"sync","chats":["c1"],"cursor":null,"limit":true}"#,
      #"{"op":"sync","chats":["c1"],"cursor":null,"limit":"10"}"#,
      #"{"op":"sync","chats":[],"cursor":null,"limit":10}"#,
      #"{"op":"sync","chats":["has space"],"cursor":null,"limit":10}"#,
      #"{"op":"sync","chats":[3],"cursor":null,"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":-1,"changedAt":"0"},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":1,"changedAt":"12a"},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":1,"changedAt":12},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":1,"changedAt":""},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":1,"changedAt":"123456789012345678901"},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":1},"limit":10}"#,
      #"{"op":"sync","chats":["c1"],"cursor":{"rowid":18446744073709551615,"changedAt":"1"},"limit":10}"#,
      #"{"op":"present","chats":["c1"],"guids":[]}"#,
      #"{"op":"present","chats":["c1"]}"#,
      #"{"op":"tail","chat":"c1","limit":0}"#,
      #"{"op":"tail","chat":"c1","limit":51}"#,
      #"{"op":"tail","chat":"c1"}"#,
      #"{"op":"tail","chats":["c1"],"limit":5}"#,
      #"{"op":"tail","chat":"has space","limit":5}"#,
      #"{"op":"tail","chat":"c1","limit":5,"extra":1}"#,
      #"{"op":"names"}"#, #"{"op":"names","handles":[]}"#, #"{"op":"names","handles":[""]}"#,
      #"{"op":"names","handles":["a",7]}"#, #"{"op":"names","handles":["a"],"x":1}"#,
      #"{"op":"names","handles":["\#(String(repeating: "a", count: 321))"]}"#,
      #"{"op":"ask_contacts","x":1}"#,
    ]
    for json in rejected { XCTAssertNil(parse(json), json) }
    let chats = (0..<1_000).map { "\"c\($0)\"" }.joined(separator: ",")
    XCTAssertNotNil(parse(#"{"op":"sync","chats":[\#(chats)],"cursor":null,"limit":1}"#))
    XCTAssertNil(parse(#"{"op":"sync","chats":[\#(chats),"c1000"],"cursor":null,"limit":1}"#))
    XCTAssertNil(parse(#"{"op":"present","chats":[\#(chats),"c1000"],"guids":["g1"]}"#))
    let handles = (0..<2_000).map { "\"h\($0)\"" }.joined(separator: ",")
    XCTAssertNotNil(parse(#"{"op":"names","handles":[\#(handles)]}"#))
    XCTAssertNil(parse(#"{"op":"names","handles":[\#(handles),"h2000"]}"#))
    let tooManyGuids = (0...5_000).map { "\"g\($0)\"" }.joined(separator: ",")
    XCTAssertNil(parse(#"{"op":"present","chats":["c1"],"guids":[\#(tooManyGuids)]}"#))
  }
}

final class HandlerTests: XCTestCase {
  let buildHash = String(repeating: "0f", count: 32)

  func handler(
    _ path: String, contacts: FakeContacts = FakeContacts(),
    responseLimit: Int = ReaderFrame.responseLimit
  ) -> ReaderHandler {
    ReaderHandler(
      databasePath: path, buildSHA256: buildHash, contacts: directory(contacts),
      responseLimit: responseLimit)
  }

  func testStatusReportsTheBuildHashAndFullDiskAccess() throws {
    let fixture = try standardFixture()
    let status = try result(handler(fixture.path).handle(Data(#"{"op":"status"}"#.utf8), peer: .gate))
    XCTAssertEqual(status["buildSha256"] as? String, buildHash)
    XCTAssertEqual(status["fullDiskAccess"] as? Bool, true)
    XCTAssertEqual(status["contacts"] as? String, "not_asked")

    XCTAssertEqual(chmod(fixture.path, 0), 0)
    defer { chmod(fixture.path, 0o644) }
    let denied = try result(handler(fixture.path).handle(Data(#"{"op":"status"}"#.utf8), peer: .owner))
    XCTAssertEqual(denied["fullDiskAccess"] as? Bool, false)
  }

  func testDoctorCountsRowsOrReportsNoAccessWithNullCounts() throws {
    let fixture = try standardFixture()
    let doctor = try result(handler(fixture.path).handle(Data(#"{"op":"doctor"}"#.utf8), peer: .owner))
    XCTAssertEqual(doctor["fullDiskAccess"] as? Bool, true)
    let counts = try XCTUnwrap(doctor["counts"] as? [String: Int])
    XCTAssertEqual(counts, ["chats": 4, "messages": 13, "handles": 3, "attachments": 3])

    XCTAssertEqual(chmod(fixture.path, 0), 0)
    defer { chmod(fixture.path, 0o644) }
    let denied = try result(handler(fixture.path).handle(Data(#"{"op":"doctor"}"#.utf8), peer: .owner))
    XCTAssertEqual(denied["fullDiskAccess"] as? Bool, false)
    XCTAssertTrue(denied["counts"] is NSNull)
    XCTAssertEqual(denied["contacts"] as? String, "not_asked")
  }

  func testStatusAndDoctorReportContactsWithoutPrompting() throws {
    let fixture = try standardFixture()
    let contacts = FakeContacts(.denied)
    let reader = handler(fixture.path, contacts: contacts)
    for op in ["status", "doctor"] {
      let reply = try result(reader.handle(Data(#"{"op":"\#(op)"}"#.utf8), peer: .owner))
      XCTAssertEqual(reply["contacts"] as? String, "denied", op)
    }
    XCTAssertEqual(contacts.requests, 0)
  }

  func testNamesAnswersTheMatchesWithoutOpeningTheDatabase() throws {
    let contacts = FakeContacts(
      .granted, cards: [ContactCard(name: "Sam Example", phones: ["+1 555 555 0101"], emails: [])])
    let reader = handler("/absent/chat.db", contacts: contacts)
    let body = Data(#"{"op":"names","handles":["+15555550101","+15555550102"]}"#.utf8)
    let reply = try result(reader.handle(body, peer: .gate))
    XCTAssertEqual(reply["contacts"] as? String, "granted")
    XCTAssertEqual(
      reply["names"] as? [[String: String]], [["handle": "+15555550101", "name": "Sam Example"]])
    XCTAssertEqual(code(reader.handle(body, peer: .owner)), "not_permitted")
  }

  func testNamesAreEmptyWithoutAccessAndAFailedReadIsUnavailable() throws {
    let body = Data(#"{"op":"names","handles":["+15555550101"]}"#.utf8)
    let refused = try result(handler("/absent/chat.db").handle(body, peer: .gate))
    XCTAssertEqual(refused["contacts"] as? String, "not_asked")
    XCTAssertEqual((refused["names"] as? [Any])?.count, 0)
    let broken = FakeContacts(.granted, failing: true)
    XCTAssertEqual(
      code(handler("/absent/chat.db", contacts: broken).handle(body, peer: .gate)), "unavailable")
  }

  func testAskContactsAnswersTheNewStateToTheOwnerToo() throws {
    let contacts = FakeContacts(answer: .granted)
    let reply = try result(
      handler("/absent/chat.db", contacts: contacts).handle(
        Data(#"{"op":"ask_contacts"}"#.utf8), peer: .owner))
    XCTAssertEqual(reply as? [String: String], ["contacts": "granted"])
    XCTAssertEqual(contacts.requests, 1)
  }

  func testDatabaseFailuresAnswerTheirCodes() throws {
    let missing = handler(NSTemporaryDirectory() + "eido-absent-\(UUID().uuidString).db")
    XCTAssertEqual(code(missing.handle(Data(#"{"op":"conversations"}"#.utf8), peer: .gate)), "unavailable")
    XCTAssertEqual(code(missing.handle(Data(#"{"op":"doctor"}"#.utf8), peer: .gate)), "unavailable")

    let mismatched = try FixtureDB(omitting: "message.date_retracted")
    XCTAssertEqual(
      code(handler(mismatched.path).handle(Data(#"{"op":"conversations"}"#.utf8), peer: .gate)),
      "schema_mismatch")

    let fixture = try standardFixture()
    XCTAssertEqual(chmod(fixture.path, 0), 0)
    defer { chmod(fixture.path, 0o644) }
    XCTAssertEqual(
      code(handler(fixture.path).handle(
        Data(#"{"op":"present","chats":["c1"],"guids":["g1"]}"#.utf8), peer: .gate)),
      "no_full_disk_access")
  }

  func testTheOwnerIsRefusedReadsAndABadRequestIsInvalidFirst() throws {
    let fixture = try standardFixture()
    let reader = handler(fixture.path)
    XCTAssertEqual(code(reader.handle(Data(#"{"op":"conversations"}"#.utf8), peer: .owner)), "not_permitted")
    XCTAssertEqual(code(reader.handle(Data(#"{"op":"conversations","x":1}"#.utf8), peer: .owner)), "invalid_request")
  }

  func testSyncRepliesMatchTheWireShape() throws {
    let fixture = try standardFixture()
    let body = Data(#"{"op":"sync","chats":["\#(directChat)","\#(groupChat)"],"cursor":null,"limit":50}"#.utf8)
    let page = try result(handler(fixture.path).handle(body, peer: .gate))
    XCTAssertEqual(page["more"] as? Bool, false)
    let cursor = try XCTUnwrap(page["nextCursor"] as? [String: Any])
    XCTAssertEqual(cursor["rowid"] as? Int, 12)
    XCTAssertEqual(cursor["changedAt"] as? String, "700000110000000000")

    let messages = try XCTUnwrap(page["messages"] as? [[String: Any]])
    let byGuid = Dictionary(uniqueKeysWithValues: messages.map { ($0["guid"] as? String ?? "", $0) })
    let first = try XCTUnwrap(byGuid["msg-0001"])
    XCTAssertEqual(
      Set(first.keys),
      ["rowid", "guid", "chat", "service", "sender", "fromMe", "sentAt", "content", "attachments"])
    XCTAssertEqual(first["rowid"] as? Int, 1)
    XCTAssertEqual(first["content"] as? [String: String], ["kind": "text", "text": "Lorem ipsum dolor"])
    let mine = try XCTUnwrap(byGuid["msg-0002"])
    XCTAssertEqual(mine["fromMe"] as? Bool, true)
    XCTAssertNil(mine["sender"])
    XCTAssertEqual(
      byGuid["msg-0011"]?["content"] as? [String: String],
      ["kind": "redacted", "reason": "verification-code"])
    XCTAssertEqual(byGuid["msg-0005"]?["content"] as? [String: String], ["kind": "unsent"])
    XCTAssertEqual(byGuid["msg-0007"]?["content"] as? [String: String], ["kind": "none"])
    XCTAssertEqual(
      byGuid["msg-0007"]?["attachments"] as? [[String: AnyHashable]],
      [["name": "IMG_0001.jpeg", "mime": "image/jpeg", "bytes": 2048]])
  }

  func testAPageOverTheReplyLimitIsHalvedUntilItFits() throws {
    let fixture = try standardFixture()
    let body = Data(#"{"op":"sync","chats":["\#(directChat)","\#(groupChat)"],"cursor":null,"limit":50}"#.utf8)
    let full = handler(fixture.path).handle(body, peer: .gate)
    let limit = full.count / 2
    let reply = handler(fixture.path, responseLimit: limit).handle(body, peer: .gate)
    XCTAssertLessThanOrEqual(reply.count, limit)
    let page = try result(reply)
    XCTAssertEqual(page["more"] as? Bool, true)
    let returned = try XCTUnwrap(page["messages"] as? [[String: Any]]).map { $0["guid"] as? String }
    XCTAssertFalse(returned.isEmpty)
    let all = try XCTUnwrap(try result(full)["messages"] as? [[String: Any]]).map { $0["guid"] as? String }
    XCTAssertEqual(returned, Array(all.prefix(returned.count)))
  }

  func testConversationsAndPresentReplies() throws {
    let fixture = try standardFixture()
    let reader = handler(fixture.path)
    let list = try result(reader.handle(Data(#"{"op":"conversations"}"#.utf8), peer: .gate))
    let conversations = try XCTUnwrap(list["conversations"] as? [[String: Any]])
    XCTAssertEqual(conversations.map { $0["guid"] as? String }, [smsChat, groupChat, directChat, quietChat])
    XCTAssertTrue(conversations[0]["displayName"] is NSNull)
    XCTAssertTrue(conversations[3]["lastMessageAt"] is NSNull)
    XCTAssertEqual(conversations.map { $0["writtenTo"] as? Bool }, [false, false, true, false])

    let present = try result(
      reader.handle(
        Data(#"{"op":"present","chats":["\#(directChat)"],"guids":["msg-0011","msg-0010"]}"#.utf8),
        peer: .gate))
    XCTAssertEqual(present["present"] as? [String], ["msg-0011"])
  }

  func testTailRepliesWithTheNewestMessagesAndTheirDelivery() throws {
    let db = try FixtureDB()
    let alex = try db.handle("alex@example.invalid")
    let direct = try db.chat(directChat, style: 45, handles: [alex])
    try db.message("out-1", chat: direct, at: 0, ["text": "lorem", "is_from_me": 1, "is_sent": 1])
    try db.message("out-2", chat: direct, at: 10, ["text": "ipsum", "is_from_me": 1, "error": 22])
    let reader = handler(db.path)
    let reply = try result(
      reader.handle(Data(#"{"op":"tail","chat":"\#(directChat)","limit":2}"#.utf8), peer: .gate))
    let messages = try XCTUnwrap(reply["messages"] as? [[String: Any]])
    XCTAssertEqual(messages.map { $0["guid"] as? String }, ["out-2", "out-1"])
    XCTAssertEqual(messages.map { $0["delivery"] as? String }, ["failed", "sent"])
  }

  func testTheOwnerMayNotTail() throws {
    let fixture = try standardFixture()
    let answer = handler(fixture.path).handle(
      Data(#"{"op":"tail","chat":"\#(directChat)","limit":2}"#.utf8), peer: .owner)
    XCTAssertEqual(code(answer), "not_permitted")
  }
}

final class TypedStreamTests: XCTestCase {
  func testTheStringIsReadForEachLengthForm() {
    XCTAssertEqual(TypedStream.body(typedStream("Lorem")), "Lorem")
    let medium = String(repeating: "ipsum ", count: 40)
    XCTAssertEqual(TypedStream.body(typedStream(medium)), medium)
    let long = String(repeating: "dolor ", count: 12_000)
    XCTAssertEqual(TypedStream.body(typedStream(long)), long)
    XCTAssertEqual(TypedStream.body(typedStream("Grüße 👋🏽 café")), "Grüße 👋🏽 café")
  }

  func testTheEightByteLengthFormIsRead() {
    XCTAssertEqual(
      TypedStream.readLength([0x00, 0x87, 0x05, 0x01, 0, 0, 0, 0, 0, 0], at: 1)?.0, 0x0105)
    XCTAssertNil(TypedStream.readLength([0x87, 0x05], at: 0))
  }

  func testDamagedOrForeignBlobsGiveNothing() {
    let whole = typedStream(String(repeating: "amet ", count: 20))
    XCTAssertNil(TypedStream.body(whole.prefix(whole.count - 60)))
    var invalid = typedStream("Lorem")
    let start = invalid.range(of: Data("Lorem".utf8))!.lowerBound
    invalid[start] = 0xff
    XCTAssertNil(TypedStream.body(invalid))
    XCTAssertNil(TypedStream.body(Data("streamtyped plain bytes".utf8)))
    XCTAssertNil(TypedStream.body(Data()))
  }
}

/// The shared cases both implementations of the rule are held to.
private struct OneTimeCodeCases: Decodable {
  let redacted: [String]
  let kept: [String]

  static func load() throws -> OneTimeCodeCases {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { root.deleteLastPathComponent() }
    let file = root.appendingPathComponent("fixtures/messages/one-time-codes.json")
    return try JSONDecoder().decode(OneTimeCodeCases.self, from: Data(contentsOf: file))
  }
}

final class OneTimeCodeTests: XCTestCase {
  func testEverySharedCodeIsFound() throws {
    let cases = try OneTimeCodeCases.load().redacted
    XCTAssertFalse(cases.isEmpty)
    for text in cases { XCTAssertTrue(OneTimeCode.contains(text), text) }
  }

  func testEverySharedOrdinaryTextIsKept() throws {
    let cases = try OneTimeCodeCases.load().kept
    XCTAssertFalse(cases.isEmpty)
    for text in cases { XCTAssertFalse(OneTimeCode.contains(text), text) }
  }

  func testAMixedCodeCountsOnlyNearAKeyword() {
    let gap = String(repeating: "lorem ", count: 14)
    XCTAssertFalse(OneTimeCode.contains("Your code. \(gap) Gate AB12CD"))
    XCTAssertTrue(OneTimeCode.contains("Gate AB12CD. \(gap) Gate 7KQ2XZ, your code"))
  }

  func testANumberToKeepToOneselfCountsOnlyNearTheRequest() {
    let gap = String(repeating: "lorem ", count: 14)
    XCTAssertFalse(OneTimeCode.contains("Do not share this. \(gap) See you 1930"))
    XCTAssertTrue(OneTimeCode.contains("Do not share this. \(gap) 4829, never share it"))
  }

  func testATextOfCapitalsIsNotTakenForACode() {
    XCTAssertFalse(OneTimeCode.contains("THE CODE IS BROKEN, CALL ME"))
    XCTAssertTrue(OneTimeCode.contains("YOUR CODE: ABCDEF"))
  }

  func testALongListOfLinksIsReadQuickly() {
    let start = Date()
    let link = "https://photos.example.org/a1b2c3d4e5f6a7b8 "
    XCTAssertFalse(OneTimeCode.contains(String(repeating: link, count: 1_000)))
    XCTAssertLessThan(Date().timeIntervalSince(start), 10)
  }

  /// The sender writes the text, so no text may make a pattern slow.
  func testLongHostileTextIsReadQuickly() {
    let start = Date()
    for unit in ["code ", "a1b2 ", "a-", "1 ", "a.b/", "https://a.b/a1-", "code a-",
      "password for a ", "code is 1 ", "https://a.b/Ab"]
    {
      _ = OneTimeCode.contains("code " + String(repeating: unit, count: 100_000 / unit.count))
    }
    XCTAssertLessThan(Date().timeIntervalSince(start), 40)
  }
}

final class OptionsTests: XCTestCase {
  let home = "/Users/someone"
  let owner: uid_t = 501

  func testTheDatabaseDefaultsToTheOwnersMessagesFolder() {
    XCTAssertEqual(
      ReaderOptions.parse(["--socket", "/tmp/r.sock", "--gate-uid", "502"], home: home, owner: owner),
      ReaderOptions(socket: "/tmp/r.sock", gateUID: 502, database: "/Users/someone/Library/Messages/chat.db"))
    XCTAssertEqual(
      ReaderOptions.parse(
        ["--db", "/tmp/x.db", "--gate-uid", "502", "--socket", "/tmp/r.sock"], home: home, owner: owner),
      ReaderOptions(socket: "/tmp/r.sock", gateUID: 502, database: "/tmp/x.db"))
  }

  func testTheOwnersUidIsTheGatesOnlyWhenTheCommandSaysSo() {
    XCTAssertEqual(
      ReaderOptions.parse(
        ["--socket", "/tmp/r.sock", "--gate-uid", "501", "--gate-is-owner"], home: home, owner: owner),
      ReaderOptions(socket: "/tmp/r.sock", gateUID: 501, database: "/Users/someone/Library/Messages/chat.db"))
    XCTAssertNotNil(
      ReaderOptions.parse(
        ["--gate-is-owner", "--socket", "/tmp/r.sock", "--gate-uid", "501"], home: home, owner: owner))
  }

  func testBadCommandLinesAreRefused() {
    let refused: [[String]] = [
      [], ["--socket", "/tmp/r.sock"], ["--gate-uid", "502"],
      ["--socket", "r.sock", "--gate-uid", "502"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "501"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "-1"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "+502"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "99999999999"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "502", "--db", "chat.db"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "502", "--socket", "/tmp/s.sock"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "502", "--verbose", "1"],
      ["--socket", "/tmp/r.sock", "--gate-uid"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "502", "--gate-is-owner"],
      ["--socket", "/tmp/r.sock", "--gate-uid", "501", "--gate-is-owner", "--gate-is-owner"],
      ["--socket", "/tmp/r.sock", "--gate-is-owner"],
    ]
    for arguments in refused {
      XCTAssertNil(ReaderOptions.parse(arguments, home: home, owner: owner), "\(arguments)")
    }
  }
}
