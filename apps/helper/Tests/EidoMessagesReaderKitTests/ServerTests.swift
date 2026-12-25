import Foundation
import XCTest

@testable import EidoMessagesReaderKit

/// Reports one uid for every socket, standing in for `getpeereid` on a socketpair.
struct FixedCredentials: PeerCredentials {
  let value: uid_t?
  func uid(of socket: Int32) -> uid_t? { value }
}

let gateUID: uid_t = 501_001
let ownerUID: uid_t = 501_002

/// A directory under /tmp short enough for a socket path (`sun_path` holds 104 bytes).
func shortTempDirectory() throws -> String {
  var template = Array("/tmp/eido-reader-XXXXXX".utf8CString)
  guard mkdtemp(&template) != nil else { throw ChatDBError.unavailable }
  return String(cString: template)
}

/// Every byte the other end sends until it closes.
func readAll(_ fd: Int32) -> Data {
  var data = Data()
  var buffer = [UInt8](repeating: 0, count: 65_536)
  while true {
    let count = read(fd, &buffer, buffer.count)
    if count <= 0 { return data }
    data.append(contentsOf: buffer[0..<count])
  }
}

func writeAll(_ fd: Int32, _ data: Data) {
  var offset = 0
  while offset < data.count {
    let sent = data.withUnsafeBytes { write(fd, $0.baseAddress! + offset, data.count - offset) }
    if sent <= 0 { return }
    offset += sent
  }
}

/// The body of a single reply frame, checking the header names its length.
func replyBody(_ frame: Data, file: StaticString = #filePath, line: UInt = #line) throws -> Data {
  XCTAssertGreaterThanOrEqual(frame.count, 4, file: file, line: line)
  let body = frame.dropFirst(4)
  XCTAssertEqual(ReaderFrame.length(frame), body.count, file: file, line: line)
  return Data(body)
}

/// Serves `bytes` from a peer with `uid` over a socketpair and returns what the server sent back.
func exchange(_ server: ReaderServer, _ bytes: Data) -> Data {
  var pair: [Int32] = [0, 0]
  XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
  let done = DispatchSemaphore(value: 0)
  let serverEnd = pair[0]
  Thread {
    server.serve(serverEnd)
    done.signal()
  }.start()
  writeAll(pair[1], bytes)
  let reply = readAll(pair[1])
  done.wait()
  close(pair[1])
  return reply
}

func socketServer(
  _ fixture: FixtureDB, peer uid: uid_t?, responseLimit: Int = ReaderFrame.responseLimit
) -> ReaderServer {
  ReaderServer(
    path: "/unused", gateUID: gateUID, ownerUID: ownerUID, credentials: FixedCredentials(value: uid),
    handler: ReaderHandler(
      databasePath: fixture.path, buildSHA256: String(repeating: "a", count: 64),
      contacts: directory(FakeContacts(answer: .denied))),
    responseLimit: responseLimit, ioTimeout: 5)
}

final class ServerTests: XCTestCase {
  func testTheGateMayUseEveryOperation() throws {
    let fixture = try standardFixture()
    let server = socketServer(fixture, peer: gateUID)
    for op in ["status", "doctor", "conversations"] {
      let reply = exchange(server, ReaderFrame.encode(try requestBody(["op": op])))
      XCTAssertEqual(try object(try replyBody(reply))["ok"] as? Bool, true, op)
    }
    let sync = exchange(
      server,
      ReaderFrame.encode(
        try requestBody(["op": "sync", "chats": [directChat], "cursor": NSNull(), "limit": 10])))
    XCTAssertEqual(try result(try replyBody(sync))["more"] as? Bool, false)
    let present = exchange(
      server,
      ReaderFrame.encode(
        try requestBody(["op": "present", "chats": [directChat], "guids": ["msg-0001"]])))
    XCTAssertEqual(try result(try replyBody(present))["present"] as? [String], ["msg-0001"])
    let tail = exchange(
      server,
      ReaderFrame.encode(try requestBody(["op": "tail", "chat": directChat, "limit": 1])))
    let tailed = try XCTUnwrap(try result(try replyBody(tail))["messages"] as? [[String: Any]])
    XCTAssertEqual(tailed.map { $0["guid"] as? String }, ["msg-0011"])
  }

  func testTheOwnerMayUseStatusDoctorAndAskContactsOnly() throws {
    let fixture = try standardFixture()
    let server = socketServer(fixture, peer: ownerUID)
    let status = exchange(server, ReaderFrame.encode(try requestBody(["op": "status"])))
    XCTAssertEqual(try result(try replyBody(status))["fullDiskAccess"] as? Bool, true)
    let doctor = exchange(server, ReaderFrame.encode(try requestBody(["op": "doctor"])))
    XCTAssertEqual(try result(try replyBody(doctor))["fullDiskAccess"] as? Bool, true)
    let asked = exchange(server, ReaderFrame.encode(try requestBody(["op": "ask_contacts"])))
    XCTAssertEqual(try result(try replyBody(asked))["contacts"] as? String, "denied")
    let refused: [[String: Any]] = [
      ["op": "conversations"],
      ["op": "names", "handles": ["+15555550101"]],
      ["op": "sync", "chats": [directChat], "cursor": NSNull(), "limit": 10],
      ["op": "present", "chats": [directChat], "guids": ["msg-0001"]],
      ["op": "tail", "chat": directChat, "limit": 1],
    ]
    for request in refused {
      let reply = exchange(server, ReaderFrame.encode(try requestBody(request)))
      XCTAssertEqual(code(try replyBody(reply)), "not_permitted", "\(request)")
    }
  }

  func testAnyOtherUidIsClosedWithoutAReply() throws {
    let fixture = try standardFixture()
    let status = ReaderFrame.encode(try requestBody(["op": "status"]))
    XCTAssertEqual(exchange(socketServer(fixture, peer: 501_003), status), Data())
    // getpeereid failing is treated the same way.
    XCTAssertEqual(exchange(socketServer(fixture, peer: nil), status), Data())
  }

  /// The login stack: the gate and the owner are one uid, so that uid reads and every other is
  /// still closed unread.
  func testAGateThatRunsAsTheOwnerReadsAndOtherUidsAreStillRefused() throws {
    let fixture = try standardFixture()
    func shared(_ peer: uid_t) -> ReaderServer {
      ReaderServer(
        path: "/unused", gateUID: ownerUID, ownerUID: ownerUID,
        credentials: FixedCredentials(value: peer),
        handler: ReaderHandler(
          databasePath: fixture.path, buildSHA256: "a", contacts: directory(FakeContacts())),
        ioTimeout: 5)
    }
    let conversations = ReaderFrame.encode(try requestBody(["op": "conversations"]))
    let reply = exchange(shared(ownerUID), conversations)
    XCTAssertEqual(try object(try replyBody(reply))["ok"] as? Bool, true)
    XCTAssertEqual(exchange(shared(gateUID), conversations), Data())
    XCTAssertEqual(exchange(shared(0), conversations), Data())
  }

  func testARequestOverOneMebibyteIsFrameTooLargeAndAnEmptyOneInvalid() throws {
    let fixture = try standardFixture()
    let server = socketServer(fixture, peer: gateUID)
    let tooLarge = exchange(server, Data([0x00, 0x10, 0x00, 0x01]))
    XCTAssertEqual(code(try replyBody(tooLarge)), "frame_too_large")
    let empty = exchange(server, Data([0, 0, 0, 0]))
    XCTAssertEqual(code(try replyBody(empty)), "invalid_request")
    // Exactly one mebibyte is read: a padded status is too big for the request schema, not the
    // frame.
    var padded = try requestBody(["op": "status"])
    padded += Data(repeating: 0x20, count: (1 << 20) - padded.count)
    let atLimit = exchange(server, ReaderFrame.encode(padded))
    XCTAssertEqual(try result(try replyBody(atLimit))["fullDiskAccess"] as? Bool, true)
  }

  func testAReplyOverTheLimitIsReplacedByUnavailable() throws {
    let fixture = try standardFixture()
    let reply = exchange(
      socketServer(fixture, peer: gateUID, responseLimit: 40),
      ReaderFrame.encode(try requestBody(["op": "conversations"])))
    XCTAssertEqual(code(try replyBody(reply)), "unavailable")
  }

  func testAClientThatStopsMidFrameIsDropped() throws {
    let fixture = try standardFixture()
    var pair: [Int32] = [0, 0]
    XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair), 0)
    let server = ReaderServer(
      path: "/unused", gateUID: gateUID, ownerUID: ownerUID,
      credentials: FixedCredentials(value: gateUID),
      handler: ReaderHandler(
        databasePath: fixture.path, buildSHA256: "x", contacts: directory(FakeContacts())),
      ioTimeout: 0.3)
    let done = DispatchSemaphore(value: 0)
    let serverEnd = pair[0]
    Thread {
      server.serve(serverEnd)
      done.signal()
    }.start()
    writeAll(pair[1], Data([0, 0, 0, 50]) + Data("{\"op\":".utf8))
    XCTAssertEqual(done.wait(timeout: .now() + 5), .success)
    XCTAssertEqual(readAll(pair[1]), Data())
    close(pair[1])
  }

  func testTheSocketIsOwnerOnlyAndAnswersOverARealConnection() throws {
    let fixture = try standardFixture()
    let base = try shortTempDirectory()
    defer { try? FileManager.default.removeItem(atPath: base) }
    let path = base + "/run/reader.sock"
    // The test process is the gate here; the owner is someone else.
    let server = ReaderServer(
      path: path, gateUID: getuid(), ownerUID: ownerUID,
      handler: ReaderHandler(
        databasePath: fixture.path, buildSHA256: "b", contacts: directory(FakeContacts())))
    try server.start()

    var info = stat()
    XCTAssertEqual(lstat(base + "/run", &info), 0)
    XCTAssertEqual(info.st_mode & 0o777, 0o700)
    XCTAssertEqual(lstat(path, &info), 0)
    XCTAssertEqual(info.st_mode & S_IFMT, S_IFSOCK)
    XCTAssertEqual(info.st_mode & 0o777, 0o600)

    let fd = try connectTo(path)
    writeAll(fd, ReaderFrame.encode(try requestBody(["op": "status"])))
    let status = try result(try replyBody(readAll(fd)))
    close(fd)
    XCTAssertEqual(status["buildSha256"] as? String, "b")

    server.stop()
    XCTAssertTrue(server.waitForConnections(timeout: 5))
    XCTAssertNotEqual(lstat(path, &info), 0)
  }

  func testAStaleSocketIsReplacedAndALiveOneRefused() throws {
    let fixture = try standardFixture()
    let base = try shortTempDirectory()
    defer { try? FileManager.default.removeItem(atPath: base) }
    let path = base + "/reader.sock"
    let handler = ReaderHandler(
      databasePath: fixture.path, buildSHA256: "c", contacts: directory(FakeContacts()))
    let first = ReaderServer(path: path, gateUID: getuid(), ownerUID: ownerUID, handler: handler)
    try first.start()
    let second = ReaderServer(path: path, gateUID: getuid(), ownerUID: ownerUID, handler: handler)
    XCTAssertThrowsError(try second.start()) {
      XCTAssertEqual($0 as? ReaderStartError, .socketFailed)
    }
    first.stop()

    // A socket file left by a reader that died.
    let stale = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(stale, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
      }
    }
    XCTAssertEqual(bound, 0)
    close(stale)
    try second.start()
    let fd = try connectTo(path)
    writeAll(fd, ReaderFrame.encode(try requestBody(["op": "status"])))
    XCTAssertEqual(try result(try replyBody(readAll(fd)))["buildSha256"] as? String, "c")
    close(fd)
    second.stop()
  }

  func testAnOpenDirectoryOrAFileAtThePathIsRefused() throws {
    let fixture = try standardFixture()
    let handler = ReaderHandler(
      databasePath: fixture.path, buildSHA256: "d", contacts: directory(FakeContacts()))
    let base = try shortTempDirectory()
    defer { try? FileManager.default.removeItem(atPath: base) }

    XCTAssertEqual(mkdir(base + "/open", 0o700), 0)
    XCTAssertEqual(chmod(base + "/open", 0o777), 0)
    let open = ReaderServer(
      path: base + "/open/reader.sock", gateUID: getuid(), ownerUID: ownerUID, handler: handler)
    XCTAssertThrowsError(try open.start()) {
      XCTAssertEqual($0 as? ReaderStartError, .socketUnsafe)
    }

    XCTAssertTrue(FileManager.default.createFile(atPath: base + "/plain", contents: Data()))
    let plain = ReaderServer(
      path: base + "/plain", gateUID: getuid(), ownerUID: ownerUID, handler: handler)
    XCTAssertThrowsError(try plain.start()) {
      XCTAssertEqual($0 as? ReaderStartError, .socketFailed)
    }
    XCTAssertTrue(FileManager.default.fileExists(atPath: base + "/plain"))

    XCTAssertEqual(symlink(base, base + "/link"), 0)
    let linked = ReaderServer(
      path: base + "/link/reader.sock", gateUID: getuid(), ownerUID: ownerUID, handler: handler)
    XCTAssertThrowsError(try linked.start()) {
      XCTAssertEqual($0 as? ReaderStartError, .socketUnsafe)
    }
  }

  func testStartRefusesWithoutABuildHash() throws {
    let options = ReaderOptions(socket: "/tmp/unused.sock", gateUID: gateUID, database: "/x.db")
    XCTAssertThrowsError(try startReader(options, buildSHA256: nil)) {
      XCTAssertEqual($0 as? ReaderStartError, .buildHashUnavailable)
    }
  }

  func testTheRunningBinaryHashIsLowerCaseHex() throws {
    let hash = try XCTUnwrap(runningBinarySHA256())
    XCTAssertEqual(hash.count, 64)
    XCTAssertTrue(hash.allSatisfy { "0123456789abcdef".contains($0) })
  }
}

/// A connected client socket to `path`.
func connectTo(_ path: String) throws -> Int32 {
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
  let result = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  guard result == 0 else {
    close(fd)
    throw ChatDBError.unavailable
  }
  return fd
}
