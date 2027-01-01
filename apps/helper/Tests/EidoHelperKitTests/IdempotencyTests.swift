import Darwin
import Foundation
import XCTest

@testable import EidoHelperKit

/// The bridge's EventKit time limit and its idempotency journal (#911).
final class IdempotencyTests: XCTestCase {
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
    _ = try? FileManager.default.subpathsOfDirectory(atPath: directory).map {
      chmod(directory + "/" + $0, 0o700)
    }
    try? FileManager.default.removeItem(atPath: directory)
  }

  func openJournal(name: String = "journal", now: Date = Date()) throws -> IdempotencyJournal {
    try IdempotencyJournal.open(parent: try canonical(directory), name: name, now: now)
  }

  @MainActor func makeHandler(
    store: FakeStore, journal: IdempotencyJournal?,
    operationSeconds: TimeInterval = BridgeLimits.operationSeconds,
    roots: any RootAdmission = ApprovedRoots(roots: []),
    log: @escaping @Sendable (String) -> Void = { _ in }
  ) throws -> BridgeHandler {
    let helper = directory + "/file-helper"
    try fileHelperBytes.write(to: URL(fileURLWithPath: helper))
    let copy = try PinnedExecutable.install(
      source: helper, sha256: fileHelperSHA, parent: try copyDirectory(directory))
    installed = copy
    return BridgeHandler(
      scripts: try ThingsScripts.load(directory: repoScripts), fileHelper: copy, roots: roots,
      runner: runner, store: { store }, buildSHA256: testBuildSHA, journal: journal,
      operationSeconds: operationSeconds,
      log: log)
  }

  func eventKit(_ operation: String, _ args: [String: Any], key: String?) throws -> Data {
    var object: [String: Any] = [
      "op": "eventkit", "request": ["operation": operation, "args": args],
    ]
    if let key { object["idempotencyKey"] = key }
    return try JSONSerialization.data(withJSONObject: object)
  }

  func createReminder(key: String?) throws -> Data {
    try eventKit("create_reminder", ["listId": "calendar-1", "title": "Synthetic"], key: key)
  }

  func thingsWrite(_ script: String, key: String?) throws -> Data {
    let pin = try XCTUnwrap(ThingsScripts.table[script])
    var object: [String: Any] = [
      "op": "things", "script": script, "sha256": pin.sha256,
      "argv": Array(repeating: "x", count: pin.argc),
    ]
    if let key { object["idempotencyKey"] = key }
    return try JSONSerialization.data(withJSONObject: object)
  }

  func failureCode(_ answer: Data) throws -> String? {
    let object = try decode(answer)
    XCTAssertEqual(object["ok"] as? Bool, false)
    return object["code"] as? String
  }

  // MARK: The EventKit limit

  @MainActor func testAnEventKitCallOverTheLimitAnswersTimeout() async throws {
    let store = FakeStore()
    store.saveDelay = 0.6
    let handler = try makeHandler(
      store: store, journal: try openJournal(), operationSeconds: 0.05)
    let started = Date()
    let answer = await handler.handle(try createReminder(key: "intent-1"))
    XCTAssertEqual(try failureCode(answer), "timeout")
    XCTAssertEqual(store.writes, 1, "the call cannot be cancelled, so the write still lands")
    XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(started), 0.5, "the call was awaited")
  }

  @MainActor func testTheOutcomeOfAWriteThatFinishesAfterTheLimitIsJournaled() async throws {
    let store = FakeStore()
    store.saveDelay = 0.5
    let handler = try makeHandler(store: store, journal: try openJournal(), operationSeconds: 0.05)
    let request = try createReminder(key: "intent-late")
    let first = await handler.handle(request)
    XCTAssertEqual(try failureCode(first), "timeout")
    // The late completion is recorded on a task of its own; wait for it, never for a clock.
    var replay = Data()
    for _ in 0..<100 {
      replay = await handler.handle(request)
      if (try? decode(replay)["ok"] as? Bool) == true { break }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    let object = try decode(replay)
    XCTAssertEqual(object["ok"] as? Bool, true)
    XCTAssertEqual((object["result"] as? [String: Any])?["id"] as? String, "created-reminder")
    XCTAssertEqual(store.writes, 1, "the retry never ran the write again")
  }

  func testWorkThatFinishesInTimeIsNeverReportedAsPastTheLimit() async {
    let late = LogBox()
    // The loss is a race between two tasks, so one call would rarely show it.
    for call in 0..<2_000 {
      let answer = await within(30, work: { call }, afterLimit: { late.add("\($0)") })
      guard answer == call else {
        return XCTFail("call \(call) answered \(String(describing: answer))")
      }
    }
    XCTAssertEqual(late.lines, [])
  }

  // MARK: Duplicate drop

  @MainActor func testASecondRequestWithTheSameKeyReplaysTheFirstAndDoesNotWrite() async throws {
    let store = FakeStore()
    let handler = try makeHandler(store: store, journal: try openJournal())
    let first = await handler.handle(try createReminder(key: "intent-2"))
    XCTAssertEqual(try decode(first)["ok"] as? Bool, true)
    // Same key, a different body: the key decides, so the answer is the first one.
    let second = await handler.handle(
      try eventKit("create_reminder", ["listId": "calendar-1", "title": "Other"], key: "intent-2"))
    XCTAssertEqual(second, first)
    XCTAssertEqual(store.writes, 1)
    XCTAssertEqual(store.reminderRows.values.map(\.title), ["Synthetic"])
  }

  @MainActor func testADifferentKeyWritesAgain() async throws {
    let store = FakeStore()
    let handler = try makeHandler(store: store, journal: try openJournal())
    _ = await handler.handle(try createReminder(key: "intent-a"))
    _ = await handler.handle(try createReminder(key: "intent-b"))
    XCTAssertEqual(store.writes, 2)
  }

  @MainActor func testAKeyOnAReadChangesNothing() async throws {
    let store = FakeStore()
    let directoryURL = try canonical(directory) + "/journal"
    let handler = try makeHandler(store: store, journal: try openJournal())
    for _ in 0..<2 {
      let answer = await handler.handle(
        try eventKit("list_calendars", [:], key: "intent-read"))
      XCTAssertEqual(try decode(answer)["ok"] as? Bool, true)
    }
    XCTAssertEqual(store.calendarReads, 2, "a read runs every time")
    XCTAssertEqual(entries(directoryURL), [], "a read leaves no journal entry")
  }

  @MainActor func testAKeylessWriteIsNotJournaled() async throws {
    let store = FakeStore()
    let handler = try makeHandler(store: store, journal: try openJournal())
    _ = await handler.handle(try createReminder(key: nil))
    _ = await handler.handle(try createReminder(key: nil))
    XCTAssertEqual(store.writes, 2)
    XCTAssertEqual(entries(try canonical(directory) + "/journal"), [])
  }

  @MainActor func testAClaimWithNoOutcomeRefusesWithTimeoutAfterARestart() async throws {
    // The helper claims the key and dies before the write finishes: the claim file is all
    // that is left. A new helper opens the same directory.
    let claimer = try openJournal()
    XCTAssertEqual(claimer.claim("intent-crash"), .run)
    let store = FakeStore()
    let handler = try makeHandler(store: store, journal: try openJournal())
    let answer = await handler.handle(try createReminder(key: "intent-crash"))
    XCTAssertEqual(try failureCode(answer), "timeout")
    XCTAssertEqual(store.writes, 0, "an unknown first attempt is never repeated")
  }

  @MainActor func testTwoRequestsWithOneKeyAtOnceWriteOnce() async throws {
    let store = FakeStore()
    store.saveDelay = 0.3
    let handler = try makeHandler(store: store, journal: try openJournal(), operationSeconds: 5)
    let request = try createReminder(key: "intent-flight")
    async let first = handler.handle(request)
    async let second = handler.handle(request)
    let answers = await [first, second]
    XCTAssertEqual(store.writes, 1)
    // Whichever claimed the key ran the write and succeeded; the other answered unknown.
    let codes = try answers.map { try decode($0)["ok"] as? Bool == true ? "ok" : failureCode($0) }
    XCTAssertEqual(codes.filter { $0 == "ok" }.count, 1)
    XCTAssertEqual(codes.filter { $0 == "timeout" }.count, 1)
  }

  @MainActor func testAKeyedThingsWriteRunsOnceAndReplays() async throws {
    let handler = try makeHandler(store: FakeStore(), journal: try openJournal())
    let request = try thingsWrite("complete-todo", key: "intent-things")
    let first = await handler.handle(request)
    let second = await handler.handle(request)
    XCTAssertEqual(try decode(first)["ok"] as? Bool, true)
    XCTAssertEqual(second, first)
    XCTAssertEqual(runner.calls.count, 1)
  }

  @MainActor func testAThingsTimeoutIsJournaledSoARetryDoesNotRunTheScript() async throws {
    runner.outcome = .timedOut
    let handler = try makeHandler(store: FakeStore(), journal: try openJournal())
    let request = try thingsWrite("add-todo", key: "intent-things-timeout")
    let first = await handler.handle(request)
    let second = await handler.handle(request)
    XCTAssertEqual(try failureCode(first), "timeout")
    XCTAssertEqual(try failureCode(second), "timeout")
    XCTAssertEqual(runner.calls.count, 1)
  }

  @MainActor func testAKeyOnAThingsReadIsIgnored() async throws {
    let handler = try makeHandler(store: FakeStore(), journal: try openJournal())
    var object = try decode(try frameBody(listTags: "intent-tags"))
    object["idempotencyKey"] = "intent-tags"
    let request = try JSONSerialization.data(withJSONObject: object)
    _ = await handler.handle(request)
    _ = await handler.handle(request)
    XCTAssertEqual(runner.calls.count, 2)
    XCTAssertEqual(entries(try canonical(directory) + "/journal"), [])
  }

  func frameBody(listTags key: String) throws -> Data {
    try JSONSerialization.data(withJSONObject: [
      "op": "things", "script": "list-tags",
      "sha256": "2a7a7f473f2cbfd0abcdfecd11b192a43bc438b2bc4d68ecfea2d371ceb5bcbe", "argv": [],
    ])
  }

  @MainActor func testAKeyedWriteWithoutAJournalIsRefusedAndNotRun() async throws {
    let store = FakeStore()
    let handler = try makeHandler(store: store, journal: nil)
    let reminder = await handler.handle(try createReminder(key: "intent-x"))
    let todo = await handler.handle(try thingsWrite("add-todo", key: "intent-x"))
    XCTAssertEqual(try failureCode(reminder), "unavailable")
    XCTAssertEqual(try failureCode(todo), "unavailable")
    XCTAssertEqual(store.writes, 0)
    XCTAssertEqual(runner.calls, [])
  }

  // MARK: Parsing

  func testKeyParsingKeepsAKeyOnWritesOnly() throws {
    let write = try BridgeRequest.parse(try createReminder(key: "k-1"))
    guard case .eventKit(_, let key) = write else { return XCTFail("not eventkit") }
    XCTAssertEqual(key, "k-1")
    let read = try BridgeRequest.parse(try eventKit("list_calendars", [:], key: "k-1"))
    guard case .eventKit(_, let readKey) = read else { return XCTFail("not eventkit") }
    XCTAssertNil(readKey)
    for script in ThingsScripts.writes {
      guard case .things(_, _, _, let key) = try BridgeRequest.parse(
        try thingsWrite(script, key: "k-2"))
      else { return XCTFail("not things") }
      XCTAssertEqual(key, "k-2", script)
    }
    for script in ThingsScripts.table.keys where !ThingsScripts.writes.contains(script) {
      guard case .things(_, _, _, let key) = try BridgeRequest.parse(
        try thingsWrite(script, key: "k-3"))
      else { return XCTFail("not things") }
      XCTAssertNil(key, script)
    }
  }

  func testKeyParsingRefusesAMalformedKey() throws {
    let tooLong = String(repeating: "a", count: idempotencyKeyLimit + 1)
    let atLimit = String(repeating: "a", count: idempotencyKeyLimit)
    XCTAssertNoThrow(try BridgeRequest.parse(try createReminder(key: atLimit)))
    for bad in [tooLong, "", "has space", "tab\t", "caf\u{e9}", "nul\u{0}", "\u{7f}"] {
      XCTAssertThrowsError(try BridgeRequest.parse(try createReminder(key: bad)), bad) {
        XCTAssertEqual($0 as? BridgeFailure, .invalidRequest, bad)
      }
    }
    // A key that is not a string is refused even on a read, where it would be dropped.
    for value: Any in [7, true, ["a"], NSNull()] {
      let object: [String: Any] = [
        "op": "eventkit", "request": ["operation": "list_calendars", "args": [:]],
        "idempotencyKey": value,
      ]
      XCTAssertThrowsError(
        try BridgeRequest.parse(try JSONSerialization.data(withJSONObject: object)), "\(value)")
    }
  }

  func testAKeyInsideTheRequestBodyIsStillRefused() {
    let text = #"{"op":"eventkit","request":{"operation":"list_calendars","args":{},"idempotencyKey":"k"}}"#
    let parsed = try? BridgeRequest.parse(Data(text.utf8))
    // The body reaches the request decoder untouched, which accepts exactly operation and
    // args, so the service refuses it.
    guard case .eventKit(let body, _)? = parsed else { return XCTFail("not parsed") }
    XCTAssertThrowsError(try Request.decode(body))
  }

  // MARK: The file budget

  @MainActor func testAFileOpGetsTheBudgetLeftNotAFreshThirtySeconds() async throws {
    let base = try canonical(directory)
    let root = try approvedRoot(base, "root")
    let handler = try makeHandler(
      store: FakeStore(), journal: try openJournal(), operationSeconds: 12,
      roots: ApprovedRoots(roots: [root]))
    let request: [String: Any] = [
      "op": "file",
      "request": [
        "op": "list",
        "root": ["path": root.path, "dev": root.dev, "ino": root.ino, "trashDir": ".eido-trash"],
        "path": ".",
      ],
    ]
    _ = await handler.handle(try JSONSerialization.data(withJSONObject: request))
    let call = try XCTUnwrap(runner.calls.first)
    XCTAssertLessThanOrEqual(call.timeout, 12, "the child never outlives the bridge's budget")
    XCTAssertGreaterThan(call.timeout, 10, "the work before the child is only a small part of it")
  }

  @MainActor func testAFileOpWhoseBudgetIsSpentBeforeTheChildDoesNotRun() async throws {
    let base = try canonical(directory)
    let root = try approvedRoot(base, "root")
    let logged = LogBox()
    let handler = try makeHandler(
      store: FakeStore(), journal: try openJournal(), operationSeconds: 0,
      roots: ApprovedRoots(roots: [root]), log: { logged.add($0) })
    let request: [String: Any] = [
      "op": "file",
      "request": [
        "op": "list",
        "root": ["path": root.path, "dev": root.dev, "ino": root.ino, "trashDir": ".eido-trash"],
        "path": ".",
      ],
    ]
    let answer = await handler.handle(try JSONSerialization.data(withJSONObject: request))
    XCTAssertEqual(try failureCode(answer), "unavailable")
    XCTAssertEqual(runner.calls, [], "no child starts once the budget is gone")
    XCTAssertEqual(logged.lines, ["file op not run: budget spent before the helper started"])
  }

  /// A file op the approved root admits, so the answer depends only on what the double does.
  func listRequest(_ root: ApprovedRoot) throws -> Data {
    try JSONSerialization.data(withJSONObject: [
      "op": "file",
      "request": [
        "op": "list",
        "root": ["path": root.path, "dev": root.dev, "ino": root.ino, "trashDir": ".eido-trash"],
        "path": ".",
      ],
    ] as [String: Any])
  }

  @MainActor func testAFileChildKilledAtItsDeadlineAnswersTimeoutNotUnavailable() async throws {
    let root = try approvedRoot(try canonical(directory), "root")
    let handler = try makeHandler(
      store: FakeStore(), journal: try openJournal(), roots: ApprovedRoots(roots: [root]))
    let request = try listRequest(root)
    // Each outcome with its answer: only a child killed at its deadline may have changed files
    // without the bridge knowing, so only that one is `timeout`.
    let outcomes: [(ProcessOutcome, String)] = [
      (.timedOut, "timeout"),
      (.exited(status: 1, stdout: Data(), stderr: Data()), "unavailable"),
      (.failedToStart, "unavailable"),
    ]
    for (outcome, code) in outcomes {
      runner.outcome = outcome
      let answer = await handler.handle(request)
      XCTAssertEqual(try failureCode(answer), code, "\(outcome)")
    }
  }

  @MainActor func testACheckBeforeTheChildThatNeverReturnsIsStoppedAtTheBudget() async throws {
    let root = try approvedRoot(try canonical(directory), "root")
    let blocking = BlockingRoots(admitting: root)
    let logged = LogBox()
    let handler = try makeHandler(
      store: FakeStore(), journal: try openJournal(), operationSeconds: 0.3, roots: blocking,
      log: { logged.add($0) })
    let started = Date()
    let answer = await handler.handle(try listRequest(root))
    let elapsed = Date().timeIntervalSince(started)
    XCTAssertEqual(try failureCode(answer), "unavailable")
    XCTAssertGreaterThanOrEqual(elapsed, 0.25, "the budget is the limit, not an early refusal")
    XCTAssertLessThan(elapsed, 3, "a stuck check does not hold the answer past the budget")
    // The check finishes late and says yes: it must not start a child now.
    blocking.release()
    try await Task.sleep(nanoseconds: 300_000_000)
    XCTAssertEqual(runner.calls, [], "a check that finished after the budget starts nothing")
    XCTAssertEqual(
      logged.lines, ["file op not run: a check before the helper started outlasted the budget"])
  }

  // MARK: The journal

  func testAnEntryIsPrivateAndNamedByTheKeysHash() throws {
    let journal = try openJournal()
    XCTAssertEqual(journal.claim("intent-3"), .run)
    let folder = try canonical(directory) + "/journal"
    var info = stat()
    XCTAssertEqual(stat(folder, &info), 0)
    XCTAssertEqual(info.st_mode & 0o7777, 0o700)
    let names = entries(folder)
    XCTAssertEqual(names, [sha256Hex(Data("intent-3".utf8))])
    XCTAssertEqual(stat(folder + "/" + names[0], &info), 0)
    XCTAssertEqual(info.st_mode & 0o7777, 0o600)
  }

  func testCompleteReplacesTheClaimWithTheOutcome() throws {
    let journal = try openJournal()
    XCTAssertEqual(journal.claim("k"), .run)
    XCTAssertEqual(journal.claim("k"), .refuse(.timeout))
    journal.complete("k", response: Data("first-answer".utf8))
    XCTAssertEqual(journal.claim("k"), .replay(Data("first-answer".utf8)))
    XCTAssertEqual(
      entries(try canonical(directory) + "/journal"), [sha256Hex(Data("k".utf8))],
      "no temporary file is left")
  }

  func testAReopenedJournalKeepsItsEntries() throws {
    let first = try openJournal()
    XCTAssertEqual(first.claim("k"), .run)
    first.complete("k", response: Data("answer".utf8))
    XCTAssertEqual(try openJournal().claim("k"), .replay(Data("answer".utf8)))
  }

  func testOpenPrunesOldEntriesAndLeftoverTemporaryFiles() throws {
    let first = try openJournal()
    XCTAssertEqual(first.claim("old"), .run)
    XCTAssertEqual(first.claim("fresh"), .run)
    let folder = try canonical(directory) + "/journal"
    let old = folder + "/" + sha256Hex(Data("old".utf8))
    let aged = Date().addingTimeInterval(-IdempotencyJournal.retention - 3600)
    try FileManager.default.setAttributes([.modificationDate: aged], ofItemAtPath: old)
    let leftover = folder + "/" + sha256Hex(Data("fresh".utf8)) + ".tmp"
    FileManager.default.createFile(atPath: leftover, contents: Data("D".utf8))
    _ = try openJournal()
    XCTAssertEqual(entries(folder), [sha256Hex(Data("fresh".utf8))])
  }

  func testAClaimThatCannotBeWrittenRefusesAsUnavailable() throws {
    let journal = try openJournal()
    let folder = try canonical(directory) + "/journal"
    XCTAssertEqual(chmod(folder, 0o500), 0)
    defer { chmod(folder, 0o700) }
    guard access(folder, W_OK) != 0 else {
      throw XCTSkip("the directory stays writable (running as root)")
    }
    XCTAssertEqual(journal.claim("k"), .refuse(.unavailable))
  }

  func testAnEntryThatCannotBeReadBackRefusesAsTimeout() throws {
    let journal = try openJournal()
    let folder = try canonical(directory) + "/journal"
    // An entry that is neither a claim nor an outcome (a stray file) is unknown, never a run.
    let name = folder + "/" + sha256Hex(Data("k".utf8))
    FileManager.default.createFile(atPath: name, contents: Data("Xjunk".utf8))
    XCTAssertEqual(journal.claim("k"), .refuse(.timeout))
  }

  func testOpenRefusesAnUnsafeDirectory() throws {
    let base = try canonical(directory)
    let wide = base + "/wide"
    try FileManager.default.createDirectory(
      atPath: wide, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o755])
    XCTAssertThrowsError(try IdempotencyJournal.open(parent: base, name: "wide")) {
      XCTAssertEqual($0 as? BridgeStartError, .idempotencyJournalUnsafe)
    }
    let target = base + "/target"
    try FileManager.default.createDirectory(
      atPath: target, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    try FileManager.default.createSymbolicLink(atPath: base + "/link", withDestinationPath: target)
    XCTAssertThrowsError(try IdempotencyJournal.open(parent: base, name: "link")) {
      XCTAssertEqual($0 as? BridgeStartError, .idempotencyJournalUnsafe)
    }
    XCTAssertThrowsError(try IdempotencyJournal.open(parent: base + "/missing")) {
      XCTAssertEqual($0 as? BridgeStartError, .idempotencyJournalFailed)
    }
  }
}

/// Collects log lines from a handler that logs off the test's thread.
final class LogBox: @unchecked Sendable {
  private let lock = NSLock()
  private var collected: [String] = []
  func add(_ line: String) {
    lock.lock()
    collected.append(line)
    lock.unlock()
  }
  var lines: [String] {
    lock.lock()
    defer { lock.unlock() }
    return collected
  }
}

/// An approved-roots check that blocks until released, as a hung file system call would. It
/// admits `root` once released.
final class BlockingRoots: RootAdmission, @unchecked Sendable {
  private let gate = DispatchSemaphore(value: 0)
  private let root: ApprovedRoot
  init(admitting root: ApprovedRoot) { self.root = root }
  func release() { gate.signal() }
  func admits(_ target: FileTarget) -> Bool {
    _ = gate.wait(timeout: .now() + 10)
    return ApprovedRoots(roots: [root]).admits(target)
  }
}
