import Darwin
import Foundation
import XCTest

@testable import EidoHelperKit

/// Answers every request with the same body; used where the handler's work is not the point.
struct FixedHandler: FrameHandler {
  let body: Data
  func handle(_ body: Data) async -> Data { self.body }
}

/// Runs a real child through `runner` and answers with its outcome: `timeout` for a child that
/// was ended, `unavailable` for anything else.
struct ChildHandler: FrameHandler {
  let runner: SystemProcessRunner
  let executable: String
  let arguments: [String]
  func handle(_ body: Data) async -> Data {
    let outcome = runner.run(
      executable: executable, arguments: arguments, environment: [:], stdin: Data(),
      outputLimit: 1024, timeout: 60)
    return BridgeFrame.failure(outcome == .timedOut ? .timeout : .unavailable)
  }
}

/// The pid numbers a test child wrote into `path`, space separated.
func pids(in path: String) -> [pid_t] {
  let text = (try? String(contentsOfFile: path, encoding: .utf8)) ?? ""
  return text.split(whereSeparator: { $0 == " " || $0 == "\n" }).compactMap { pid_t($0) }
}

/// True once no process has `pid`, polling because a killed process is reaped a moment later.
func goneSoon(_ pid: pid_t, within seconds: TimeInterval = 3) -> Bool {
  let deadline = Date().addingTimeInterval(seconds)
  while Date() < deadline {
    if kill(pid, 0) != 0, errno == ESRCH { return true }
    usleep(20_000)
  }
  return kill(pid, 0) != 0 && errno == ESRCH
}

/// Waits until `pids(in:)` has `count` entries.
func waitForPids(_ path: String, count: Int, within seconds: TimeInterval = 5) -> [pid_t] {
  let deadline = Date().addingTimeInterval(seconds)
  while Date() < deadline, pids(in: path).count < count { usleep(20_000) }
  return pids(in: path)
}

// MARK: Socket and directory checks (#867)

final class SocketStartChecksTests: XCTestCase {
  var base = ""

  override func setUpWithError() throws {
    base = try shortTempDirectory()
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(atPath: base)
  }

  /// A directory under `base` with `mode`, and a server whose socket would be inside it.
  func server(
    directoryMode: mode_t, owner: uid_t = geteuid()
  ) throws -> (BridgeServer<FixedHandler>, String) {
    let directory = base + "/sock-dir"
    try? FileManager.default.removeItem(atPath: directory)
    try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: false)
    XCTAssertEqual(chmod(directory, directoryMode), 0)
    let server = BridgeServer(
      path: directory + "/bridge.sock", peerUID: getuid(),
      credentials: FixedCredentials(uid: getuid()), handler: FixedHandler(body: Data()),
      owner: owner)
    return (server, directory)
  }

  func startFails(_ server: BridgeServer<some FrameHandler>, with expected: BridgeStartError) {
    XCTAssertThrowsError(try server.start()) {
      XCTAssertEqual($0 as? BridgeStartError, expected)
    }
  }

  func testDirectoriesOpenToGroupOrOthersAreRefusedAndNothingIsBound() throws {
    for mode: mode_t in [0o770, 0o707, 0o777, 0o720, 0o702] {
      let (server, directory) = try self.server(directoryMode: mode)
      startFails(server, with: .socketUnsafe)
      XCTAssertEqual(entries(directory), [], "a socket was bound in a directory of mode \(mode)")
    }
  }

  func testDirectoriesClosedToGroupAndOthersAreServed() throws {
    // Group and others may read and search the directory; only writing is unsafe.
    for mode: mode_t in [0o700, 0o750, 0o755] {
      let (server, directory) = try self.server(directoryMode: mode)
      XCTAssertNoThrow(try server.start(), "mode \(mode)")
      XCTAssertEqual(entries(directory), ["bridge.sock"])
      server.stop()
    }
  }

  func testDirectoryOwnedBySomeoneElseIsRefused() throws {
    // The server believes the bridge runs as another user, so the test's own directory is foreign.
    let (server, directory) = try self.server(directoryMode: 0o700, owner: geteuid() &+ 1)
    startFails(server, with: .socketUnsafe)
    XCTAssertEqual(entries(directory), [])
  }

  func testSymbolicLinkToADirectoryIsRefused() throws {
    let real = base + "/real"
    try FileManager.default.createDirectory(
      atPath: real, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    let link = base + "/link"
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: real)
    let server = BridgeServer(
      path: link + "/bridge.sock", peerUID: getuid(), credentials: FixedCredentials(uid: getuid()),
      handler: FixedHandler(body: Data()))
    startFails(server, with: .socketUnsafe)
    XCTAssertEqual(entries(real), [])
  }

  func testMissingDirectoryFailsWithoutBeingMadeUnsafe() throws {
    let server = BridgeServer(
      path: base + "/absent/bridge.sock", peerUID: getuid(),
      credentials: FixedCredentials(uid: getuid()), handler: FixedHandler(body: Data()))
    startFails(server, with: .socketFailed)
  }

  // The stale-socket owner cannot be made on disk without a second user, so the rule is checked
  // over `stat` values, with the same function `start` calls.

  func statValue(mode: mode_t, uid: uid_t) -> stat {
    var value = stat()
    value.st_mode = mode
    value.st_uid = uid
    return value
  }

  func testStaleSocketOfAnotherOwnerIsRefused() {
    let directory = statValue(mode: S_IFDIR | 0o700, uid: 501)
    XCTAssertThrowsError(
      try SocketSafety.check(
        directory: directory, existing: statValue(mode: S_IFSOCK | 0o600, uid: 502), owner: 501)
    ) { XCTAssertEqual($0 as? BridgeStartError, .socketUnsafe) }
    XCTAssertNoThrow(
      try SocketSafety.check(
        directory: directory, existing: statValue(mode: S_IFSOCK | 0o600, uid: 501), owner: 501))
    XCTAssertNoThrow(try SocketSafety.check(directory: directory, existing: nil, owner: 501))
  }

  func testAnythingButASocketAtThePathIsRefused() {
    let directory = statValue(mode: S_IFDIR | 0o700, uid: 501)
    for kind in [S_IFREG, S_IFLNK, S_IFDIR, S_IFIFO] {
      XCTAssertThrowsError(
        try SocketSafety.check(
          directory: directory, existing: statValue(mode: kind | 0o600, uid: 501), owner: 501)
      ) { XCTAssertEqual($0 as? BridgeStartError, .socketFailed, "kind \(kind)") }
    }
  }

  func testDirectoryThatIsNotADirectoryOrIsWritableIsRefused() {
    let cases: [(mode_t, uid_t)] = [
      (S_IFLNK | 0o700, 501), (S_IFREG | 0o700, 501), (S_IFDIR | 0o770, 501),
      (S_IFDIR | 0o707, 501), (S_IFDIR | 0o700, 502),
    ]
    for (mode, uid) in cases {
      XCTAssertThrowsError(
        try SocketSafety.check(
          directory: statValue(mode: mode, uid: uid), existing: nil, owner: 501),
        "mode \(String(mode, radix: 8)) uid \(uid)"
      ) { XCTAssertEqual($0 as? BridgeStartError, .socketUnsafe) }
    }
  }
}

// MARK: One overall write deadline (#867)

final class BridgeWriteDeadlineTests: XCTestCase {
  var base = ""

  override func setUpWithError() throws {
    base = try shortTempDirectory()
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(atPath: base)
  }

  /// Sends one small request, then reads `chunk` bytes every `gap` seconds until the bridge
  /// closes the connection or `limit` passes. Returns what was read, whether the bridge closed
  /// it, and how long that took.
  func slowReader(_ path: String, chunk: Int, gap: TimeInterval, limit: TimeInterval) throws -> (
    bytes: Int, closed: Bool, seconds: TimeInterval
  ) {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    XCTAssertGreaterThanOrEqual(fd, 0)
    defer { close(fd) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
    let connected = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    XCTAssertEqual(connected, 0)
    let request = try frame(["op": "status"])
    request.withUnsafeBytes { _ = write(fd, $0.baseAddress!, $0.count) }
    let started = Date()
    var total = 0
    var buffer = [UInt8](repeating: 0, count: chunk)
    while Date().timeIntervalSince(started) < limit {
      let count = read(fd, &buffer, buffer.count)
      if count <= 0 { return (total, true, Date().timeIntervalSince(started)) }
      total += count
      usleep(useconds_t(gap * 1_000_000))
    }
    return (total, false, Date().timeIntervalSince(started))
  }

  func testPeerThatReadsALittleAtATimeIsDroppedAtOneOverallDeadline() throws {
    // 8 MiB cannot be read at 1 KiB per 50 ms (about 7 minutes). A deadline per send call
    // would be renewed by every KiB read, so the connection would still be open at the limit.
    let body = Data(repeating: 0x61, count: 8 * 1024 * 1024)
    let path = base + "/bridge.sock"
    let server = BridgeServer(
      path: path, peerUID: getuid(), credentials: FixedCredentials(uid: getuid()),
      handler: FixedHandler(body: body), ioTimeout: 0.6)
    try server.start()
    defer { server.stop() }
    let result = try slowReader(path, chunk: 1024, gap: 0.05, limit: 6)
    XCTAssertTrue(result.closed, "the bridge was still writing after \(result.seconds) s")
    XCTAssertLessThan(result.seconds, 3)
    XCTAssertLessThan(result.bytes, body.count / 2, "most of the response was delivered")
    XCTAssertTrue(server.waitForConnections(timeout: 2), "the serving thread did not end")
  }

  func testPeerThatReadsPromptlyGetsTheWholeResponse() throws {
    // The deadline must not cut a healthy peer off: 1 MiB read at full speed ends well inside it.
    let body = Data(repeating: 0x62, count: 1024 * 1024)
    let path = base + "/bridge.sock"
    let server = BridgeServer(
      path: path, peerUID: getuid(), credentials: FixedCredentials(uid: getuid()),
      handler: FixedHandler(body: body), ioTimeout: 5)
    try server.start()
    defer { server.stop() }
    let result = try slowReader(path, chunk: 64 * 1024, gap: 0, limit: 5)
    XCTAssertEqual(result.bytes, body.count + BridgeFrame.headerBytes)
  }
}

// MARK: Things argument total (#867)

final class ThingsArgvCapTests: XCTestCase {
  func parse(argument: String, count: Int) throws -> BridgeRequest {
    try BridgeRequest.parse(
      try JSONSerialization.data(withJSONObject: [
        "op": "things", "script": "add-project", "sha256": "a",
        "argv": Array(repeating: argument, count: count),
      ]))
  }

  func testTotalBytesAreCountedInUTF8NotScalars() throws {
    let ascii = String(repeating: "a", count: 65_536)
    // 8 x 64 KiB is exactly the cap, which is allowed.
    XCTAssertNoThrow(try parse(argument: ascii, count: 8))
    // One byte over, across the arguments, is refused though every argument is within its own cap.
    let over = Array(repeating: ascii, count: 7) + [ascii + "b"]
    XCTAssertThrowsError(
      try BridgeRequest.parse(
        try JSONSerialization.data(withJSONObject: [
          "op": "things", "script": "add-project", "sha256": "a", "argv": over,
        ]))
    ) { XCTAssertEqual($0 as? BridgeFailure, .invalidRequest) }
  }

  func testMultiByteScalarsReachTheCapSooner() throws {
    // Four arguments of 65,536 two-byte scalars are 512 KiB: at the cap. Five are over it.
    let wide = String(repeating: "\u{e9}", count: 65_536)
    XCTAssertNoThrow(try parse(argument: wide, count: 4))
    XCTAssertThrowsError(try parse(argument: wide, count: 5)) {
      XCTAssertEqual($0 as? BridgeFailure, .invalidRequest)
    }
  }
}

// MARK: EventKit request bytes survive the bridge unchanged in meaning (#867)

final class EventKitReencodeParityTests: XCTestCase {
  /// Every field the helper reads, as text, for comparing two decodes of one request.
  func fields(_ request: Request) -> [String] {
    ["operation=\(request.operation.rawValue)"]
      + Mirror(reflecting: request.args).children.map { "\($0.label ?? "?")=\($0.value)" }
  }

  /// What `Request.decode` reads from `request` directly, and what the bridge hands the same handler
  /// after parsing the envelope and re-encoding the request. Both nil means both refuse it.
  func bothPaths(_ request: [String: Any]) throws -> ([String]?, [String]?) {
    let raw = try JSONSerialization.data(withJSONObject: request)
    let direct = (try? Request.decode(raw)).map(fields)
    let envelope = try JSONSerialization.data(withJSONObject: ["op": "eventkit", "request": request])
    var bridged: [String]?
    if case .eventKit(let body, _) = try BridgeRequest.parse(envelope) {
      bridged = (try? Request.decode(body)).map(fields)
    }
    return (direct, bridged)
  }

  func testEveryOperationDecodesTheSameThroughTheBridge() throws {
    let shapes: [[String: Any]] = [
      ["operation": "list_calendars", "args": [:]],
      ["operation": "list_reminder_lists", "args": [:]],
      [
        "operation": "list_events",
        "args": ["calendarId": "cal/1", "start": "2026-01-01T00:00:00Z", "end": "2026-01-08T00:00:00Z"],
      ],
      [
        "operation": "list_reminders",
        "args": ["listId": "list/1", "completedSince": "2026-01-01T00:00:00+01:00"],
      ],
      [
        "operation": "create_event",
        "args": [
          "calendarId": "c", "title": "Synthetic/event \\ \"quoted\"", "start": "2026-02-03T10:00:00Z",
          "end": "2026-02-03T11:00:00Z", "allDay": false, "location": "Room \u{e9}\u{4e2d}\u{1f600}",
          "notes": "line one\nline two\ttabbed / slash \u{2028}",
        ],
      ],
      [
        "operation": "create_event",
        "args": [
          "calendarId": "c", "title": "All day", "start": "2026-02-03T00:00:00Z",
          "end": "2026-02-04T00:00:00Z", "allDay": true,
        ],
      ],
      [
        "operation": "update_event",
        "args": [
          "id": "e1", "calendarId": "c", "title": "t", "start": "2026-02-03T10:00:00.250Z",
          "end": "2026-02-03T11:00:00Z", "allDay": false, "location": "", "notes": "",
        ],
      ],
      [
        "operation": "create_reminder",
        "args": ["listId": "l", "title": "Buy", "notes": "n/a", "due": "2026-03-01T09:00:00-05:00"],
      ],
      ["operation": "complete_reminder", "args": ["id": "r/1"]],
    ]
    for shape in shapes {
      let (direct, bridged) = try bothPaths(shape)
      XCTAssertNotNil(direct, "the decoder refused \(shape)")
      XCTAssertEqual(bridged, direct, "\(shape)")
    }
  }

  func testRequestsTheDecoderRefusesAreRefusedThroughTheBridge() throws {
    let refused: [[String: Any]] = [
      ["operation": "list_calendars", "args": ["extra": "x"]],
      ["operation": "create_event", "args": ["calendarId": "c", "title": "t", "start": "2026-02-03T10:00:00Z", "end": "2026-02-03T11:00:00Z", "allDay": 1]],
      ["operation": "create_event", "args": ["calendarId": "c", "title": "t", "start": "2026-02-03T10:00:00Z", "end": "2026-02-03T11:00:00Z", "allDay": "false"]],
      ["operation": "create_reminder", "args": ["listId": "l", "title": "a\u{0}b"]],
      ["operation": "create_reminder", "args": ["listId": "l", "title": String(repeating: "x", count: 201)]],
      ["operation": "create_reminder", "args": ["listId": "l", "title": NSNull()]],
      ["operation": "complete_reminder", "args": ["id": "r"], "extra": true],
      ["operation": "delete_event", "args": ["id": "e"]],
    ]
    for shape in refused {
      let (direct, bridged) = try bothPaths(shape)
      XCTAssertNil(direct, "the decoder accepted \(shape)")
      XCTAssertNil(bridged, "the bridge accepted \(shape)")
    }
  }
}

// MARK: Children end with the group, and at shutdown (#867)

final class ChildProcessGroupTests: XCTestCase {
  var base = ""

  override func setUpWithError() throws {
    base = try shortTempDirectory()
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(atPath: base)
  }

  func testChildRunsWithDefaultSignalDispositionsEvenWhenTheBridgeIgnoresThem() {
    // The bridge ignores SIGTERM; an ignored signal stays ignored across exec, so a child that
    // did not get the default back would survive its own `kill -TERM`.
    let before = signal(SIGTERM, SIG_IGN)
    defer { signal(SIGTERM, before) }
    let outcome = SystemProcessRunner(children: ChildProcesses()).run(
      executable: "/bin/sh", arguments: ["-c", "kill -TERM $$; sleep 0.2; exit 7"],
      environment: [:], stdin: Data(), outputLimit: 1024, timeout: 10)
    XCTAssertEqual(outcome, .exited(status: -1, stdout: Data(), stderr: Data()))
  }

  func testChildStartsInTheRootDirectory() {
    XCTAssertEqual(
      SystemProcessRunner(children: ChildProcesses()).run(
        executable: "/bin/pwd", arguments: [], environment: [:], stdin: Data(),
        outputLimit: 1024, timeout: 10),
      .exited(status: 0, stdout: Data("/\n".utf8), stderr: Data()))
  }

  func testDescendantLeftBehindByAnExitedChildIsKilled() throws {
    let file = base + "/pids"
    let outcome = SystemProcessRunner(children: ChildProcesses()).run(
      executable: "/bin/sh",
      arguments: ["-c", #"/bin/sleep 60 >/dev/null 2>&1 & echo $! > "$0""#, file],
      environment: [:], stdin: Data(), outputLimit: 1024, timeout: 10)
    XCTAssertEqual(outcome, .exited(status: 0, stdout: Data(), stderr: Data()))
    let grandchild = try XCTUnwrap(waitForPids(file, count: 1).first)
    XCTAssertTrue(goneSoon(grandchild), "the grandchild outlived the child that started it")
  }

  func testTimeoutEndsTheWholeGroup() throws {
    let file = base + "/pids"
    let outcome = SystemProcessRunner(children: ChildProcesses()).run(
      executable: "/bin/sh",
      arguments: ["-c", #"/bin/sleep 60 & echo $$ $! > "$0"; wait"#, file],
      environment: [:], stdin: Data(), outputLimit: 1024, timeout: 0.5)
    XCTAssertEqual(outcome, .timedOut)
    let started = waitForPids(file, count: 2)
    XCTAssertEqual(started.count, 2)
    for pid in started { XCTAssertTrue(goneSoon(pid), "pid \(pid) outlived the timeout") }
  }

  func testShutdownEndsARunningChildAndItsRequestAnswersTimeout() throws {
    let file = base + "/pids"
    let children = ChildProcesses()
    let server = BridgeServer(
      path: base + "/bridge.sock", peerUID: getuid(),
      credentials: FixedCredentials(uid: getuid()),
      handler: ChildHandler(
        runner: SystemProcessRunner(children: children), executable: "/bin/sh",
        arguments: ["-c", #"/bin/sleep 60 & echo $$ $! > "$0"; wait"#, file]))
    try server.start()
    let path = base + "/bridge.sock"
    let answer = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var response: Data?
    DispatchQueue.global().async {
      response = blockingExchange(path, (try? frame(["op": "status"])) ?? Data())
      answer.signal()
    }
    let started = waitForPids(file, count: 2)
    XCTAssertEqual(started.count, 2, "the child did not start")
    XCTAssertEqual(children.runningCount, 1)

    server.stop()
    let begun = Date()
    let report = BridgeShutdown.finish(
      waits: [server.waitForConnections(timeout:)], children: children, drain: 0.5, grace: 3,
      log: { _ in })
    XCTAssertFalse(report.drained)
    XCTAssertEqual(report.endedChildren, 1)
    XCTAssertLessThan(Date().timeIntervalSince(begun), 3.5, "the grace outlasted its answer")
    XCTAssertEqual(answer.wait(timeout: .now() + 3), .success)
    XCTAssertEqual(try decode(try body(of: response))["code"] as? String, "timeout")
    XCTAssertEqual(children.runningCount, 0)
    for pid in started { XCTAssertTrue(goneSoon(pid), "pid \(pid) outlived the shutdown") }
    // Nothing starts once the children have been ended.
    XCTAssertEqual(
      SystemProcessRunner(children: children).run(
        executable: "/bin/echo", arguments: [], environment: [:], stdin: Data(), outputLimit: 16,
        timeout: 5),
      .failedToStart)
  }

  func testShutdownWithNothingRunningReturnsAtOnceWithoutTheGrace() throws {
    let server = BridgeServer(
      path: base + "/bridge.sock", peerUID: getuid(),
      credentials: FixedCredentials(uid: getuid()), handler: FixedHandler(body: Data()))
    try server.start()
    server.stop()
    let begun = Date()
    let report = BridgeShutdown.finish(
      waits: [server.waitForConnections(timeout:)], children: ChildProcesses(), drain: 5,
      grace: 5, log: { _ in })
    XCTAssertEqual(report, BridgeShutdown.Report(drained: true, endedChildren: 0))
    XCTAssertLessThan(Date().timeIntervalSince(begun), 1)
  }

  func testDrainAndGraceStayInsideLaunchdsExitTimeout() {
    // launchd's default is 20 s from SIGTERM to SIGKILL.
    XCTAssertLessThan(BridgeShutdown.drainSeconds + BridgeShutdown.graceSeconds, 20)
  }

  /// The handler of a signal must not wait for the main queue, which an EventKit fetch can hold.
  @MainActor func testSignalHandlerRunsWhileTheMainThreadIsBusy() {
    let fired = DispatchSemaphore(value: 0)
    let sources = BridgeShutdown.watch([SIGUSR2]) { fired.signal() }
    defer {
      sources.forEach { $0.cancel() }
      signal(SIGUSR2, SIG_DFL)
    }
    // This test holds the main thread (it runs on it and does not return to the run loop) while
    // it waits, as a long EventKit call on the main actor would.
    XCTAssertTrue(Thread.isMainThread)
    kill(getpid(), SIGUSR2)
    XCTAssertEqual(fired.wait(timeout: .now() + 3), .success)
  }
}
