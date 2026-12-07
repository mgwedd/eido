import Foundation
import XCTest

@testable import EidoHelperKit

/// A model the tests drive: it records every prompt it is given and answers as told.
final class FakeOnDeviceModel: OnDeviceModel, @unchecked Sendable {
  private let lock = NSLock()
  private var seen: [OnDevicePrompt] = []
  var state: OnDeviceAvailability = .available
  var reply: Result<String, OnDeviceFailure> = .success("a reply")
  /// How long `respond` takes, so a test can outlast the handler's limit.
  var delay: TimeInterval = 0

  var prompts: [OnDevicePrompt] {
    lock.lock()
    defer { lock.unlock() }
    return seen
  }

  func availability() -> OnDeviceAvailability { state }

  private func record(_ prompt: OnDevicePrompt) {
    lock.lock()
    seen.append(prompt)
    lock.unlock()
  }

  func respond(_ prompt: OnDevicePrompt) async throws -> String {
    record(prompt)
    if delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
    return try reply.get()
  }
}

/// Collects the handler's log lines.
final class LogLines: @unchecked Sendable {
  private let lock = NSLock()
  private var collected: [String] = []

  var lines: [String] {
    lock.lock()
    defer { lock.unlock() }
    return collected
  }

  func append(_ line: String) {
    lock.lock()
    collected.append(line)
    lock.unlock()
  }
}

final class OnDeviceTests: XCTestCase {
  var model = FakeOnDeviceModel()
  var log = LogLines()

  override func setUp() {
    model = FakeOnDeviceModel()
    log = LogLines()
  }

  func makeHandler(respondSeconds: TimeInterval = OnDeviceLimits.respondSeconds)
    -> OnDeviceHandler
  {
    let log = self.log
    return OnDeviceHandler(
      model: model, respondSeconds: respondSeconds, log: { log.append($0) })
  }

  func send(_ handler: OnDeviceHandler, _ request: [String: Any]) async throws -> [String: Any] {
    try decode(await handler.handle(try JSONSerialization.data(withJSONObject: request)))
  }

  func respondRequest(_ extra: [String: Any] = [:]) -> [String: Any] {
    ["op": "respond", "kind": "ask.answer", "prompt": "synthetic prompt"].merging(extra) { $1 }
  }

  // MARK: Request parsing

  func testParsesAvailabilityAndRespond() throws {
    XCTAssertEqual(
      try OnDeviceRequest.parse(Data(#"{"op":"availability"}"#.utf8)), .availability)
    let full = try OnDeviceRequest.parse(
      try JSONSerialization.data(
        withJSONObject: respondRequest([
          "instructions": "be brief", "maxTokens": 256, "temperature": 0.5,
        ])))
    XCTAssertEqual(
      full,
      .respond(
        OnDevicePrompt(
          kind: "ask.answer", instructions: "be brief", prompt: "synthetic prompt", maxTokens: 256,
          temperature: 0.5)))
    let minimal = try OnDeviceRequest.parse(JSONSerialization.data(withJSONObject: respondRequest()))
    XCTAssertEqual(
      minimal,
      .respond(
        OnDevicePrompt(
          kind: "ask.answer", instructions: nil, prompt: "synthetic prompt", maxTokens: nil,
          temperature: nil)))
  }

  func testRefusesMalformedRequests() throws {
    let tooLong = String(repeating: "a", count: OnDeviceLimits.textScalars + 1)
    let refused: [[String: Any]] = [
      ["op": "availability", "kind": "ask.answer"],
      ["op": "respond", "kind": "ask.answer"],
      ["op": "respond", "prompt": "p"],
      respondRequest(["extra": 1]),
      respondRequest(["kind": "Ask.Answer"]),
      respondRequest(["kind": "ask..answer"]),
      respondRequest(["kind": "ask.answer\n"]),
      respondRequest(["kind": String(repeating: "a", count: 65)]),
      respondRequest(["kind": 7]),
      respondRequest(["prompt": ""]),
      respondRequest(["prompt": "has\u{0}nul"]),
      respondRequest(["prompt": tooLong]),
      respondRequest(["instructions": ""]),
      respondRequest(["instructions": tooLong]),
      respondRequest(["maxTokens": 0]),
      respondRequest(["maxTokens": OnDeviceLimits.maxTokens + 1]),
      respondRequest(["maxTokens": 1.5]),
      respondRequest(["maxTokens": true]),
      respondRequest(["maxTokens": "10"]),
      respondRequest(["temperature": -0.1]),
      respondRequest(["temperature": 2.1]),
      respondRequest(["temperature": false]),
    ]
    for request in refused {
      let body = try JSONSerialization.data(withJSONObject: request)
      XCTAssertThrowsError(try OnDeviceRequest.parse(body), "\(request.keys.sorted())") {
        XCTAssertEqual($0 as? OnDeviceCode, .invalidRequest)
      }
    }
    for body in ["[]", "\"respond\"", "{", "{\"op\":7}", ""] {
      XCTAssertThrowsError(try OnDeviceRequest.parse(Data(body.utf8)), body) {
        XCTAssertEqual($0 as? OnDeviceCode, .invalidRequest)
      }
    }
    XCTAssertThrowsError(try OnDeviceRequest.parse(Data(#"{"op":"file"}"#.utf8))) {
      XCTAssertEqual($0 as? OnDeviceCode, .unknownOp)
    }
  }

  func testAcceptsTheLimitsExactly() throws {
    let edge = String(repeating: "a", count: OnDeviceLimits.textScalars)
    let body = try JSONSerialization.data(
      withJSONObject: respondRequest([
        "prompt": edge, "maxTokens": OnDeviceLimits.maxTokens, "temperature": 2,
        "kind": "digest.summarize",
      ]))
    guard case .respond(let prompt) = try OnDeviceRequest.parse(body) else {
      return XCTFail("not a respond request")
    }
    XCTAssertEqual(prompt.maxTokens, 4_096)
    XCTAssertEqual(prompt.temperature, 2)
    XCTAssertEqual(prompt.prompt.unicodeScalars.count, 32_768)
  }

  // MARK: Handler

  func testRespondReturnsTheModelReplyAndGivesItTheKindAndPrompt() async throws {
    model.reply = .success("the \"answer\" / done")
    let response = try await send(
      makeHandler(), respondRequest(["instructions": "be brief", "maxTokens": 64]))
    XCTAssertEqual(response["ok"] as? Bool, true)
    let result = try XCTUnwrap(response["result"] as? [String: Any])
    XCTAssertEqual(result["text"] as? String, "the \"answer\" / done")
    XCTAssertEqual(
      model.prompts,
      [
        OnDevicePrompt(
          kind: "ask.answer", instructions: "be brief", prompt: "synthetic prompt", maxTokens: 64,
          temperature: nil)
      ])
  }

  func testAnUnavailableModelIsReportedAndNeverGetsAPrompt() async throws {
    let cases: [(OnDeviceUnavailableReason, String)] = [
      (.unsupportedOS, "unsupported_os"), (.deviceNotEligible, "device_not_eligible"),
      (.appleIntelligenceNotEnabled, "apple_intelligence_not_enabled"),
      (.modelNotReady, "model_not_ready"), (.other, "other"),
    ]
    for (reason, word) in cases {
      model.state = .unavailable(reason)
      let probe = try await send(makeHandler(), ["op": "availability"])
      let result = try XCTUnwrap(probe["result"] as? [String: Any])
      XCTAssertEqual(result["available"] as? Bool, false)
      XCTAssertEqual(result["reason"] as? String, word)
      let response = try await send(makeHandler(), respondRequest())
      XCTAssertEqual(response["ok"] as? Bool, false)
      XCTAssertEqual(response["code"] as? String, "unavailable")
    }
    XCTAssertEqual(model.prompts, [])
  }

  func testAvailabilityReportsAnAvailableModel() async throws {
    let response = try await send(makeHandler(), ["op": "availability"])
    XCTAssertEqual(response["ok"] as? Bool, true)
    let result = try XCTUnwrap(response["result"] as? [String: Any])
    XCTAssertEqual(result["available"] as? Bool, true)
    XCTAssertNil(result["reason"])
  }

  func testModelFailuresMapToCodes() async throws {
    model.reply = .failure(.contextExceeded)
    var response = try await send(makeHandler(), respondRequest())
    XCTAssertEqual(response["code"] as? String, "context_exceeded")
    model.reply = .failure(.failed)
    response = try await send(makeHandler(), respondRequest())
    XCTAssertEqual(response["code"] as? String, "failed")
    model.reply = .success("")
    response = try await send(makeHandler(), respondRequest())
    XCTAssertEqual(response["code"] as? String, "failed", "an empty reply is a failure")
    model.reply = .success(String(repeating: "a", count: OnDeviceLimits.replyBytes + 1))
    response = try await send(makeHandler(), respondRequest())
    XCTAssertEqual(response["code"] as? String, "failed", "a reply over the limit is a failure")
    model.reply = .success(String(repeating: "a", count: OnDeviceLimits.replyBytes))
    response = try await send(makeHandler(), respondRequest())
    XCTAssertEqual(response["ok"] as? Bool, true, "a reply at the limit is kept")
  }

  func testASlowModelTimesOut() async throws {
    model.delay = 3
    let started = Date()
    let response = try await send(makeHandler(respondSeconds: 0.1), respondRequest())
    XCTAssertEqual(response["code"] as? String, "timeout")
    XCTAssertLessThan(Date().timeIntervalSince(started), 2, "the handler waited for the model")
  }

  func testInvalidRequestsNeverReachTheModel() async throws {
    let handler = makeHandler()
    var response = try await send(handler, respondRequest(["maxTokens": 0]))
    XCTAssertEqual(response["code"] as? String, "invalid_request")
    response = try await send(handler, ["op": "things"])
    XCTAssertEqual(response["code"] as? String, "unknown_op")
    let garbage = try decode(await handler.handle(Data("not json".utf8)))
    XCTAssertEqual(garbage["code"] as? String, "invalid_request")
    XCTAssertEqual(model.prompts, [])
  }

  // MARK: No text in logs

  func testLogLinesNameTheKindAndOutcomeNeverTheTextOrReply() async throws {
    let secretPrompt = "PROMPT-TEXT-7Q2 mail from alice@example.invalid"
    let secretReply = "REPLY-TEXT-9Z4 invoice total"
    let handler = makeHandler(respondSeconds: 0.1)
    model.reply = .success(secretReply)
    _ = try await send(
      handler, respondRequest(["prompt": secretPrompt, "instructions": "INSTR-TEXT-3K8"]))
    model.reply = .failure(.contextExceeded)
    _ = try await send(handler, respondRequest(["prompt": secretPrompt]))
    model.reply = .failure(.failed)
    _ = try await send(handler, respondRequest(["prompt": secretPrompt]))
    model.reply = .success(secretReply)
    model.delay = 3
    _ = try await send(handler, respondRequest(["prompt": secretPrompt]))
    model.delay = 0
    model.state = .unavailable(.modelNotReady)
    _ = try await send(handler, respondRequest(["prompt": secretPrompt]))
    _ = try await send(handler, respondRequest(["prompt": ""]))
    XCTAssertEqual(
      log.lines,
      [
        "on-device ask.answer: ok", "on-device ask.answer: context_exceeded",
        "on-device ask.answer: failed", "on-device ask.answer: timeout",
        "on-device ask.answer: unavailable",
      ])
    let everything = log.lines.joined(separator: "\n")
    for secret in ["PROMPT-TEXT", "REPLY-TEXT", "INSTR-TEXT", "alice@example"] {
      XCTAssertFalse(everything.contains(secret), secret)
    }
  }

  // MARK: Socket

  func startServer(
    credentials: PeerCredentials = SocketPeerCredentials(), peerUser: String = NSUserName()
  ) throws -> (BridgeServer<OnDeviceHandler>, String, String) {
    let directory = try shortTempDirectory()
    let path = directory + "/model.sock"
    let server = try startOnDeviceServer(
      InferenceOptions(socket: path, peerUser: peerUser), model: model, credentials: credentials)
    return (server, path, directory)
  }

  func testARealSocketServesAFramedRespondRequest() async throws {
    let (server, path, directory) = try startServer()
    defer {
      server.stop()
      try? FileManager.default.removeItem(atPath: directory)
    }
    model.reply = .success("over the socket")
    let response = await exchange(
      path, try frame(respondRequest(["kind": "extraction.fields"])))
    let reply = try decode(try body(of: response))
    XCTAssertEqual((reply["result"] as? [String: Any])?["text"] as? String, "over the socket")
    XCTAssertEqual(model.prompts.map(\.kind), ["extraction.fields"])
    var info = stat()
    XCTAssertEqual(stat(path, &info), 0)
    XCTAssertEqual(info.st_mode & 0o777, 0o600, "the socket is owner-only")
  }

  func testAPeerThatIsNotTheNamedUserIsClosedWithoutAnswer() async throws {
    let (server, path, directory) = try startServer(
      credentials: FixedCredentials(uid: getuid() &+ 1))
    defer {
      server.stop()
      try? FileManager.default.removeItem(atPath: directory)
    }
    let response = await exchange(path, try frame(respondRequest()))
    XCTAssertEqual(response, Data())
    XCTAssertEqual(model.prompts, [])
  }

  func testStartRefusesAnUnknownPeerUser() throws {
    let directory = try shortTempDirectory()
    defer { try? FileManager.default.removeItem(atPath: directory) }
    XCTAssertThrowsError(
      try startOnDeviceServer(
        InferenceOptions(socket: directory + "/m.sock", peerUser: "no-such-user-eido"),
        model: model)
    ) {
      XCTAssertEqual($0 as? BridgeStartError, .peerUserUnknown)
    }
  }

  // MARK: Flags

  func testModeParsesTheInferenceFlagsTogetherOrNotAtAll() {
    let sha = String(repeating: "a", count: 64)
    let bridge = [
      "--bridge", "--socket", "/tmp/s", "--peer-user", "_eidogate", "--things-scripts", "/opt/t",
      "--file-helper", "/opt/f", "--file-helper-sha256", sha,
    ]
    XCTAssertEqual(
      HelperMode.parse(bridge + ["--inference-socket", "/tmp/m", "--inference-peer-user", "_eidodata"]),
      .bridge(
        BridgeOptions(
          socket: "/tmp/s", peerUser: "_eidogate", thingsScripts: "/opt/t", fileHelper: "/opt/f",
          fileHelperSHA256: sha,
          inference: InferenceOptions(socket: "/tmp/m", peerUser: "_eidodata"))))
    XCTAssertNil(HelperMode.parse(bridge + ["--inference-socket", "/tmp/m"]))
    XCTAssertNil(HelperMode.parse(bridge + ["--inference-peer-user", "_eidodata"]))
    XCTAssertNil(
      HelperMode.parse(bridge + ["--inference-socket", "m.sock", "--inference-peer-user", "_eidodata"]))
    XCTAssertNil(
      HelperMode.parse(bridge + ["--inference-socket", "/tmp/m", "--inference-peer-user", ""]))
    XCTAssertNil(
      HelperMode.parse(
        bridge + [
          "--inference-socket", "/tmp/m", "--inference-socket", "/tmp/n",
          "--inference-peer-user", "_eidodata",
        ]))
  }

  // MARK: Nothing leaves the machine

  /// The helper's sources, comments removed, one string per file.
  func sources() throws -> [String: String] {
    let directory = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources")
    var found: [String: String] = [:]
    let walker = try XCTUnwrap(FileManager.default.enumerator(atPath: directory.path))
    for case let name as String in walker where name.hasSuffix(".swift") {
      let text = try String(contentsOf: directory.appendingPathComponent(name), encoding: .utf8)
      found[name] = text.split(separator: "\n", omittingEmptySubsequences: false)
        .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
        .joined(separator: "\n")
    }
    return found
  }

  func testTheModelFileOpensNoNetworkAndNamesNoPrivateCloudCompute() throws {
    let files = try sources()
    let model = try XCTUnwrap(files["EidoHelperKit/OnDeviceModel.swift"])
    for forbidden in [
      "URLSession", "URLRequest", "URLConnection", "NWConnection", "NWPathMonitor", "import Network",
      "CFNetwork", "CFStream", "CFSocket", "getaddrinfo", "AF_INET", "connect(", "Process(",
    ] {
      XCTAssertFalse(model.contains(forbidden), "OnDeviceModel.swift uses \(forbidden)")
    }
    XCTAssertTrue(
      model.contains("SystemLanguageModel.default"), "the on-device model is not the one built")
    for (name, text) in files {
      XCTAssertFalse(text.contains("PrivateCloudCompute"), "\(name) names Private Cloud Compute")
    }
  }

  func testTheModelSessionIsBuiltOnlyFromTheOnDeviceModel() throws {
    let model = try XCTUnwrap(sources()["EidoHelperKit/OnDeviceModel.swift"])
    let sessions = model.components(separatedBy: "LanguageModelSession(")
    XCTAssertEqual(sessions.count - 1, 1, "one place builds a session")
    XCTAssertTrue(
      sessions[1].hasPrefix("\n          model: SystemLanguageModel.default"),
      "the session is built on another model")
  }
}
