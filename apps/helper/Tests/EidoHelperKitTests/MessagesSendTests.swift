import Foundation
import XCTest

@testable import EidoHelperKit

/// The bridge's `messages_send` op (ADR 0014, decision 8). No test starts `osascript`: the
/// recording runner stands in for it, so no message is ever sent.
final class MessagesSendTests: XCTestCase {
  var directory = ""
  var runner = RecordingRunner()
  var installed: PinnedExecutable?

  override func setUpWithError() throws {
    directory = try shortTempDirectory()
    installed = nil
    runner = RecordingRunner()
  }

  override func tearDownWithError() throws {
    installed?.remove()
    try? FileManager.default.removeItem(atPath: directory)
  }

  @MainActor func makeHandler(journal: IdempotencyJournal?) throws -> BridgeHandler {
    let helper = directory + "/file-helper"
    try fileHelperBytes.write(to: URL(fileURLWithPath: helper))
    let copy = try PinnedExecutable.install(
      source: helper, sha256: fileHelperSHA, parent: try copyDirectory(directory))
    installed = copy
    return BridgeHandler(
      scripts: try ThingsScripts.load(directory: repoScripts), fileHelper: copy,
      roots: ApprovedRoots(roots: []), runner: runner, store: { FakeStore() },
      buildSHA256: testBuildSHA, journal: journal, log: { _ in })
  }

  func journal() throws -> IdempotencyJournal {
    try IdempotencyJournal.open(parent: try canonical(directory), name: "journal", now: Date())
  }

  func request(
    to: Any = "+15550100", service: Any = "iMessage", text: Any = "Running late",
    key: Any? = "intent-1", extra: [String: Any] = [:]
  ) throws -> Data {
    var object: [String: Any] = ["op": "messages_send", "to": to, "service": service, "text": text]
    if let key { object["idempotencyKey"] = key }
    for (name, value) in extra { object[name] = value }
    return try JSONSerialization.data(withJSONObject: object)
  }

  func failureCode(_ answer: Data) throws -> String? {
    let object = try decode(answer)
    XCTAssertEqual(object["ok"] as? Bool, false)
    return object["code"] as? String
  }

  // MARK: The pinned script

  func testTheEmbeddedScriptMatchesItsPinnedHash() {
    XCTAssertEqual(sha256Hex(Data(MessagesSendScript.source.utf8)), MessagesSendScript.sha256)
  }

  func testTheScriptTakesItsInputsAsArgumentsAndSplicesNothing() {
    let source = MessagesSendScript.source
    XCTAssertTrue(source.contains("item 1 of argv"))
    XCTAssertTrue(source.contains("item 2 of argv"))
    XCTAssertTrue(source.contains("item 3 of argv"))
    XCTAssertFalse(source.contains("do shell script"))
    XCTAssertFalse(source.contains("run script"))
  }

  // MARK: Parsing

  func testAValidRequestParsesWithItsKey() throws {
    let parsed = try BridgeRequest.parse(try request())
    XCTAssertEqual(
      parsed,
      .messagesSend(
        to: "+15550100", service: "iMessage", text: "Running late", idempotencyKey: "intent-1"))
  }

  func testARequestWithoutAKeyIsInvalid() throws {
    XCTAssertThrowsError(try BridgeRequest.parse(try request(key: nil))) {
      XCTAssertEqual($0 as? BridgeFailure, .invalidRequest)
    }
  }

  func testMalformedRequestsAreInvalid() throws {
    let long = String(repeating: "a", count: MessagesSendScript.textLimit + 1)
    let cases: [(String, Data)] = [
      ("empty recipient", try request(to: "")),
      ("recipient with a space", try request(to: "+1 555 0100")),
      ("recipient too long", try request(to: String(repeating: "a", count: 321))),
      ("unknown service", try request(service: "RCS")),
      ("empty text", try request(text: "")),
      ("text too long", try request(text: long)),
      ("text with NUL", try request(text: "a\u{0}b")),
      ("text not a string", try request(text: 5)),
      ("extra field", try request(extra: ["script": "tell application \"Finder\""])),
      ("bad key", try request(key: "has space")),
    ]
    for (name, data) in cases {
      XCTAssertThrowsError(try BridgeRequest.parse(data), name) {
        XCTAssertEqual($0 as? BridgeFailure, .invalidRequest, name)
      }
    }
  }

  func testTheLongestTextAndMultibyteTextParse() throws {
    let longest = String(repeating: "é", count: MessagesSendScript.textLimit)
    XCTAssertNoThrow(try BridgeRequest.parse(try request(text: longest)))
  }

  // MARK: Running

  @MainActor func testASendRunsTheScriptOnceWithTheThreeArguments() async throws {
    let handler = try makeHandler(journal: try journal())
    runner.outcome = .exited(status: 0, stdout: Data("sent\n".utf8), stderr: Data())
    let answer = await handler.handle(try request(text: "Meet at 5; \"bring\" it"))
    let object = try decode(answer)
    XCTAssertEqual(object["ok"] as? Bool, true)
    let call = try XCTUnwrap(runner.calls.first)
    XCTAssertEqual(runner.calls.count, 1)
    XCTAssertEqual(call.executable, "/usr/bin/osascript")
    XCTAssertEqual(call.arguments, ["-", "+15550100", "iMessage", "Meet at 5; \"bring\" it"])
    XCTAssertEqual(call.stdin, Data(MessagesSendScript.source.utf8))
    XCTAssertEqual(call.timeout, 10)
  }

  @MainActor func testASecondRequestWithTheSameKeyReplaysAndSendsNothing() async throws {
    let handler = try makeHandler(journal: try journal())
    let first = await handler.handle(try request())
    let second = await handler.handle(try request())
    XCTAssertEqual(second, first)
    XCTAssertEqual(runner.calls.count, 1)
  }

  @MainActor func testASendWithoutAJournalIsRefusedAndRunsNothing() async throws {
    let handler = try makeHandler(journal: nil)
    let answer = await handler.handle(try request())
    XCTAssertEqual(try failureCode(answer), "unavailable")
    XCTAssertTrue(runner.calls.isEmpty)
  }

  @MainActor func testADeniedAutomationGrantIsAutomationDenied() async throws {
    let handler = try makeHandler(journal: try journal())
    runner.outcome = .exited(
      status: 1, stdout: Data(),
      stderr: Data("execution error: Not authorized to send Apple events to Messages. (-1743)".utf8))
    let answer = await handler.handle(try request())
    XCTAssertEqual(try failureCode(answer), "automation_denied")
  }

  @MainActor func testAnyOtherFailureIsUnavailable() async throws {
    let handler = try makeHandler(journal: try journal())
    runner.outcome = .exited(status: 1, stdout: Data(), stderr: Data("syntax error".utf8))
    let answer = await handler.handle(try request())
    XCTAssertEqual(try failureCode(answer), "unavailable")
  }

  @MainActor func testAScriptKilledAtItsLimitIsATimeoutNotProofNothingWasSent() async throws {
    let handler = try makeHandler(journal: try journal())
    runner.outcome = .timedOut
    let answer = await handler.handle(try request())
    XCTAssertEqual(try failureCode(answer), "timeout")
  }

  @MainActor func testAnOverflowingReplyIsATimeout() async throws {
    let handler = try makeHandler(journal: try journal())
    runner.outcome = .overflow
    let answer = await handler.handle(try request())
    XCTAssertEqual(try failureCode(answer), "timeout")
  }
}
