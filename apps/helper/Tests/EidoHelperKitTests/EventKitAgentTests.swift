import Darwin
import Foundation
import XCTest

@testable import EidoHelperKit

/// The Helper's own LaunchAgent (#1263): the options it parses, the ops it serves and refuses,
/// and a real server on a temporary socket. Every store is a `FakeStore`; nothing opens EventKit.
final class EventKitAgentTests: XCTestCase {
  var directory = ""

  override func setUpWithError() throws {
    directory = try shortTempDirectory()
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(atPath: directory)
  }

  func listCalendars() throws -> Data {
    try JSONSerialization.data(withJSONObject: [
      "op": "eventkit", "request": ["operation": "list_calendars", "args": [:] as [String: Any]],
    ])
  }

  func createReminder(key: String) throws -> Data {
    try JSONSerialization.data(withJSONObject: [
      "op": "eventkit", "idempotencyKey": key,
      "request": [
        "operation": "create_reminder", "args": ["listId": "calendar-1", "title": "Synthetic"],
      ],
    ])
  }

  func journal() throws -> IdempotencyJournal {
    try IdempotencyJournal.open(parent: try canonical(directory), name: "journal")
  }

  // MARK: Mode switch

  func testAgentModeParsing() {
    XCTAssertEqual(
      HelperMode.parse(["--eventkit-agent", "--socket", "/tmp/h.sock"]),
      .eventKitAgent(EventKitAgentOptions(socket: "/tmp/h.sock")))
    XCTAssertEqual(
      HelperMode.parse([
        "--eventkit-agent", "--idempotency-dir", "/opt/j", "--socket", "/tmp/h.sock",
      ]),
      .eventKitAgent(EventKitAgentOptions(socket: "/tmp/h.sock", idempotencyDir: "/opt/j")))
    let refused: [[String]] = [
      ["--eventkit-agent"],
      ["--eventkit-agent", "--socket"],
      ["--eventkit-agent", "--socket", "h.sock"],
      ["--eventkit-agent", "--socket", "/tmp/h.sock", "--idempotency-dir", "j"],
      ["--eventkit-agent", "--socket", "/tmp/a", "--socket", "/tmp/b"],
      ["--eventkit-agent", "--socket", "/tmp/h.sock", "--peer-user", "_eidogate"],
      ["--eventkit-agent", "--idempotency-dir", "/opt/j"],
      ["--authorize", "--eventkit-agent", "--socket", "/tmp/h.sock"],
    ]
    for arguments in refused {
      XCTAssertNil(HelperMode.parse(arguments), "\(arguments)")
    }
  }

  // MARK: Handler

  @MainActor func testStatusAnswersTheBuildHash() async throws {
    let handler = EventKitAgentHandler(store: { FakeStore() }, buildSHA256: testBuildSHA)
    let answer = try decode(
      await handler.handle(try JSONSerialization.data(withJSONObject: ["op": "status"])))
    XCTAssertEqual(
      answer["result"] as? NSDictionary, ["buildSha256": testBuildSHA] as NSDictionary)
  }

  @MainActor func testAnEventKitReadAnswersAsTheHelperServiceDoes() async throws {
    let store = FakeStore()
    let handler = EventKitAgentHandler(store: { store }, buildSHA256: testBuildSHA)
    let answer = try decode(await handler.handle(try listCalendars()))
    XCTAssertEqual(answer["ok"] as? Bool, true)
    let result = try XCTUnwrap(answer["result"] as? [String: Any])
    let calendars = try XCTUnwrap(result["calendars"] as? [[String: Any]])
    XCTAssertEqual(calendars.map { $0["id"] as? String }, ["calendar-1"])
    XCTAssertEqual(store.calendarReads, 1)
  }

  @MainActor func testRefusedAccessAnswersPermissionDenied() async throws {
    let store = FakeStore()
    store.allowed = false
    let handler = EventKitAgentHandler(store: { store }, buildSHA256: testBuildSHA)
    let answer = try decode(await handler.handle(try listCalendars()))
    XCTAssertEqual(answer["ok"] as? Bool, false)
    XCTAssertEqual(answer["code"] as? String, "permission_denied")
  }

  @MainActor func testOnlyEventKitAndStatusAreServed() async throws {
    let handler = EventKitAgentHandler(store: { FakeStore() }, buildSHA256: testBuildSHA)
    let pin = try XCTUnwrap(ThingsScripts.table["list-tags"])
    let others: [[String: Any]] = [
      ["op": "things", "script": "list-tags", "sha256": pin.sha256, "argv": [] as [String]],
      [
        "op": "messages_send", "to": "+15550100", "service": "iMessage", "text": "x",
        "idempotencyKey": "k-1",
      ],
      ["op": "file", "request": ["op": "identify", "path": "/tmp"]],
    ]
    for request in others {
      let answer = try decode(
        await handler.handle(try JSONSerialization.data(withJSONObject: request)))
      XCTAssertEqual(answer["ok"] as? Bool, false)
      XCTAssertEqual(answer["code"] as? String, "unknown_op", "\(request)")
    }
  }

  @MainActor func testAKeyedWriteWithoutAJournalIsRefused() async throws {
    let store = FakeStore()
    let handler = EventKitAgentHandler(store: { store }, buildSHA256: testBuildSHA)
    let answer = try decode(await handler.handle(try createReminder(key: "intent-1")))
    XCTAssertEqual(answer["code"] as? String, "unavailable")
    XCTAssertEqual(store.writes, 0)
  }

  @MainActor func testAKeyedWriteRunsOnceAndItsRetryReplays() async throws {
    let store = FakeStore()
    let handler = EventKitAgentHandler(
      store: { store }, buildSHA256: testBuildSHA, journal: try journal())
    let first = await handler.handle(try createReminder(key: "intent-2"))
    XCTAssertEqual(try decode(first)["ok"] as? Bool, true)
    let second = await handler.handle(try createReminder(key: "intent-2"))
    XCTAssertEqual(second, first)
    XCTAssertEqual(store.writes, 1)
  }

  @MainActor func testACallPastTheLimitAnswersTimeout() async throws {
    let store = FakeStore()
    store.saveDelay = 0.5
    let handler = EventKitAgentHandler(
      store: { store }, buildSHA256: testBuildSHA, journal: try journal(), operationSeconds: 0.05)
    let answer = try decode(await handler.handle(try createReminder(key: "intent-3")))
    XCTAssertEqual(answer["code"] as? String, "timeout")
  }

  // MARK: Server

  @MainActor func testTheAgentServesItsOwnUserOnAnOwnerOnlySocket() async throws {
    let store = FakeStore()
    let socket = directory + "/helper.sock"
    let server = try startEventKitAgent(
      EventKitAgentOptions(socket: socket, idempotencyDir: directory + "/journal"),
      buildSHA256: testBuildSHA, store: { store })
    defer { server.stop() }
    var info = stat()
    XCTAssertEqual(lstat(socket, &info), 0)
    XCTAssertEqual(info.st_mode & 0o777, 0o600)
    let answer = try decode(try body(of: await exchange(socket, BridgeFrame.encode(try listCalendars()))))
    XCTAssertEqual(answer["ok"] as? Bool, true)
  }

  @MainActor func testAnotherUserIsRefused() async throws {
    let socket = directory + "/helper.sock"
    let server = try startEventKitAgent(
      EventKitAgentOptions(socket: socket, idempotencyDir: directory + "/journal"),
      credentials: FixedCredentials(uid: getuid() + 1), buildSHA256: testBuildSHA,
      store: { FakeStore() })
    defer { server.stop() }
    let response = await exchange(socket, BridgeFrame.encode(try listCalendars()))
    XCTAssertEqual(response ?? Data(), Data(), "a peer of another uid gets no response")
  }

  @MainActor func testWithoutABuildHashTheAgentDoesNotStart() throws {
    XCTAssertThrowsError(
      try startEventKitAgent(
        EventKitAgentOptions(socket: directory + "/helper.sock"), buildSHA256: nil,
        store: { FakeStore() })
    ) { XCTAssertEqual($0 as? BridgeStartError, .buildHashUnavailable) }
    XCTAssertFalse(FileManager.default.fileExists(atPath: directory + "/helper.sock"))
  }
}
