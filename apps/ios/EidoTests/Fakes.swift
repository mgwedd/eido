import CryptoKit
import Foundation

@testable import Eido

/// A streamed reply a test feeds piece by piece.
struct FakeStreamReply: Sendable {
    var status = 200
    var contentType = "text/event-stream"
    var pieces: AsyncThrowingStream<Data, Error>
}

/// The writing end of a `FakeStreamReply`.
final class StreamFeed: Sendable {
    let reply: FakeStreamReply
    private let continuation: AsyncThrowingStream<Data, Error>.Continuation

    init(status: Int = 200, contentType: String = "text/event-stream") {
        let (pieces, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        self.reply = FakeStreamReply(status: status, contentType: contentType, pieces: pieces)
        self.continuation = continuation
    }

    func send(_ text: String) { continuation.yield(Data(text.utf8)) }
    func send(_ data: Data) { continuation.yield(data) }
    func finish() { continuation.finish() }
    func fail(_ error: any Error) { continuation.finish(throwing: error) }
}

/// Answers each request from a closure and records what was sent. A streamed request is answered
/// by `stream` when given, otherwise from the plain handler as one JSON piece.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (status: Int, body: Data)
    typealias StreamHandler = @Sendable (URLRequest) throws -> FakeStreamReply

    private let lock = NSLock()
    private var recorded: [URLRequest] = []
    private let handler: Handler
    private let streamHandler: StreamHandler?

    init(_ handler: @escaping Handler, stream: StreamHandler? = nil) {
        self.handler = handler
        self.streamHandler = stream
    }

    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, Error>) {
        if let streamHandler {
            lock.withLock { recorded.append(request) }
            let reply = try streamHandler(request)
            return (try Self.response(for: request, status: reply.status, contentType: reply.contentType), reply.pieces)
        }
        let (body, response) = try await send(request)
        let pieces = AsyncThrowingStream<Data, Error> { continuation in
            continuation.yield(body)
            continuation.finish()
        }
        return (response, pieces)
    }

    private static func response(for request: URLRequest, status: Int, contentType: String) throws -> HTTPURLResponse {
        guard let url = request.url,
              let response = HTTPURLResponse(
                url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": contentType])
        else { throw APIError.invalidResponse }
        return response
    }

    var requests: [URLRequest] { lock.withLock { recorded } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { recorded.append(request) }
        let (status, body) = try handler(request)
        return (body, try Self.response(for: request, status: status, contentType: "application/json"))
    }
}

/// A P-256 key in software, standing in for the Secure Enclave, which the simulator does not have.
final class SoftwareSigner: DeviceSigner, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.Signing.PrivateKey?
    private var signFailure: DeviceKeyError?
    private var createFailure: DeviceKeyError?
    private(set) var signCount = 0

    init(hasKey: Bool = false) {
        if hasKey { key = P256.Signing.PrivateKey() }
    }

    func failNextSign(with error: DeviceKeyError) { lock.withLock { signFailure = error } }
    func failCreate(with error: DeviceKeyError) { lock.withLock { createFailure = error } }

    func hasKey() -> Bool { lock.withLock { key != nil } }

    func createKey() async throws -> Data {
        try lock.withLock {
            if let failure = createFailure { throw failure }
            let fresh = P256.Signing.PrivateKey()
            key = fresh
            return fresh.publicKey.x963Representation
        }
    }

    func publicKey() throws -> Data {
        try lock.withLock {
            guard let key else { throw DeviceKeyError.keyMissing }
            return key.publicKey.x963Representation
        }
    }

    func sign(_ message: Data, reason: String) async throws -> Data {
        try lock.withLock {
            if let failure = signFailure {
                signFailure = nil
                throw failure
            }
            guard let key else { throw DeviceKeyError.keyMissing }
            signCount += 1
            return try key.signature(for: message).derRepresentation
        }
    }

    func deleteKey() { lock.withLock { key = nil } }
}

final class MemorySettings: SettingsStore, @unchecked Sendable {
    private let lock = NSLock()
    private var _origin: ServerOrigin?
    private var _isEnrolled = false
    private var _loss: EnrolmentLoss?
    private var _unsettled: UnsettledSetup?
    private var _isLockedByOwner = false
    private var _appearance = Appearance.system
    private var _outside: [String: Bool] = [:]

    init(origin: ServerOrigin? = nil, isEnrolled: Bool = false, loss: EnrolmentLoss? = nil) {
        _origin = origin
        _isEnrolled = isEnrolled
        _loss = loss
    }

    var origin: ServerOrigin? {
        get { lock.withLock { _origin } }
        set { lock.withLock { _origin = newValue } }
    }
    var isEnrolled: Bool {
        get { lock.withLock { _isEnrolled } }
        set { lock.withLock { _isEnrolled = newValue } }
    }
    var loss: EnrolmentLoss? {
        get { lock.withLock { _loss } }
        set { lock.withLock { _loss = newValue } }
    }
    var unsettled: UnsettledSetup? {
        get { lock.withLock { _unsettled } }
        set { lock.withLock { _unsettled = newValue } }
    }
    var isLockedByOwner: Bool {
        get { lock.withLock { _isLockedByOwner } }
        set { lock.withLock { _isLockedByOwner = newValue } }
    }
    var appearance: Appearance {
        get { lock.withLock { _appearance } }
        set { lock.withLock { _appearance = newValue } }
    }
    var outside: [String: Bool] {
        get { lock.withLock { _outside } }
        set { lock.withLock { _outside = newValue } }
    }
}

/// base64url without the code under test: Foundation base64 with the alphabet swapped.
func independentBase64URLDecode(_ text: String) -> Data? {
    var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while base64.count % 4 != 0 { base64 += "=" }
    return Data(base64Encoded: base64)
}

func independentBase64URLEncode(_ data: Data) -> String {
    data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

/// A stand-in for the gate and core that checks what the app sends the way the real gate does
/// (ADR 0016): the signature over `authenticatorData || SHA-256(clientDataJSON)` against the
/// registered key, the ceremony type, challenge and origin, the credential id and rpId hash.
final class FakeServer: @unchecked Sendable {
    let origin: ServerOrigin
    private let lock = NSLock()

    // Configuration.
    private var _sessionEndsAt: Date?
    private var _revoked = false
    private var _rejectEnrolment = false
    private var _rejectLogin = false
    private var _recoveryKey: String? = "RK-TEST-0001"
    private var _reachable = true
    private var _askStatus = 200
    private var _askBody = FakeServer.answeredBody
    private var _setupLoss: SetupLoss?
    private var _otherKeys = 0
    /// Answers held back, by path, until the test lets them go.
    private var held: [String: AsyncGate] = [:]
    /// The owner's recovery key the gate holds now, and the pending recovery's window.
    private var _activeRecoveryKey = "RK-OLD-0001"
    private var _recovery: (startedAt: Date, maturesAt: Date, expiresAt: Date)?
    /// Added to the wall clock, so a test can step over the recovery delay.
    private var _offset: TimeInterval = 0

    // What the server saw.
    private var registeredSPKI: Data?
    private var _verifiedTypes: [String] = []
    private var _violations: [String] = []
    private var _askQuestions: [String] = []
    private var _spokenFlags: [Bool?] = []
    private var challengeCounter = 0

    init(origin: ServerOrigin, now: Date) {
        self.origin = origin
    }

    /// What becomes of the request that sends a new device key.
    enum SetupLoss: Sendable {
        /// The gate takes the key, and its answer is lost, replaced by a proxy's, or cut short.
        case noAnswer, badGateway, unreadable
        /// The gate takes the key and can't be reached from then on.
        case thenOffline
        /// The gate never sees it.
        case neverArrived
    }

    /// Loses the next request that sends a new key, once.
    func loseSetup(_ loss: SetupLoss) { lock.withLock { _setupLoss = loss } }

    /// Holds back the next answer at `path`: the server has given it, and it is still on its way.
    func hold(_ path: String, until gate: AsyncGate) { lock.withLock { held[path] = gate } }
    /// Whether that answer was given and now waits.
    func isHolding(_ path: String) -> Bool { lock.withLock { held[path] == nil } }

    func count(_ path: String) -> Int { transport.requests.filter { $0.url?.path == path }.count }

    var verifiedTypes: [String] { lock.withLock { _verifiedTypes } }
    var violations: [String] { lock.withLock { _violations } }
    var askQuestions: [String] { lock.withLock { _askQuestions } }
    /// What each question said about being spoken. Nil: nothing.
    var spokenFlags: [Bool?] { lock.withLock { _spokenFlags } }
    var now: Date { lock.withLock { Date().addingTimeInterval(_offset) } }
    var recoveryPending: Bool { lock.withLock { _recovery != nil } }
    var activeRecoveryKey: String { lock.withLock { _activeRecoveryKey } }

    func advance(by seconds: TimeInterval) { lock.withLock { _offset += seconds } }

    /// Another enrolled device, or the web Admin page, cancels the pending recovery.
    func cancelRecovery() { lock.withLock { _recovery = nil } }

    func configure(
        sessionEndsAt: Date?? = nil, revoked: Bool? = nil, rejectEnrolment: Bool? = nil,
        rejectLogin: Bool? = nil, recoveryKey: String?? = nil, reachable: Bool? = nil,
        askStatus: Int? = nil, askBody: String? = nil, registeredSPKI spki: Data?? = nil, otherKeys: Int? = nil
    ) {
        lock.withLock {
            if let sessionEndsAt { _sessionEndsAt = sessionEndsAt }
            if let revoked { _revoked = revoked }
            if let rejectEnrolment { _rejectEnrolment = rejectEnrolment }
            if let rejectLogin { _rejectLogin = rejectLogin }
            if let recoveryKey { _recoveryKey = recoveryKey }
            if let reachable { _reachable = reachable }
            if let askStatus { _askStatus = askStatus }
            if let askBody { _askBody = askBody }
            if let spki { registeredSPKI = spki }
            if let otherKeys { _otherKeys = otherKeys }
        }
    }

    static let answeredBody = """
    {"status":"answered","answer":"The invoice is due Friday [M1].","citations":[{"tag":"M1","documentId":"doc-1",
    "source":"mail","sourceRef":"ref-1","title":"Invoice 42","occurredAt":"2026-12-01T09:00:00Z",
    "injectionSuspected":false}],"coverage":{"searched":120,"matched":4,"readInFull":2,
    "label":"Searched 120, matched 4, read 2 in full"},"figures":[],"possiblyTruncated":false}
    """

    lazy var transport = FakeTransport { [self] request in try handle(request) }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        let path = request.url?.path ?? ""
        let sendsKey = path == "/api/gate/device/enroll" || path == "/api/gate/passkey/recover/complete"
        let loss: SetupLoss? = lock.withLock {
            guard sendsKey else { return nil }
            defer { _setupLoss = nil }
            return _setupLoss
        }
        if loss == .neverArrived { throw URLError(.networkConnectionLost) }
        let reply = try answer(request)
        lock.withLock { held.removeValue(forKey: path) }?.wait()
        switch loss {
        case nil, .neverArrived: return reply
        case .noAnswer: throw URLError(.networkConnectionLost)
        case .badGateway: return json(502, ["error": ["code": "verification_failed", "message": "Bad gateway."]])
        case .unreadable: return (200, Data("{}".utf8))
        case .thenOffline:
            configure(reachable: false)
            throw URLError(.networkConnectionLost)
        }
    }

    private func answer(_ request: URLRequest) throws -> (status: Int, body: Data) {
        guard lock.withLock({ _reachable }) else { throw URLError(.notConnectedToInternet) }
        guard let url = request.url, url.host == origin.host else { return (404, Data()) }
        if request.httpMethod == "POST", request.value(forHTTPHeaderField: "Content-Type") != "application/json" {
            return (415, Data())
        }
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch (request.httpMethod ?? "", url.path) {
        case ("GET", "/api/gate/passkey/status"): return status()
        case ("GET", "/api/gate/passkeys"): return passkeys()
        case ("POST", "/api/gate/passkey/enroll/options"): return challenge()
        case ("POST", "/api/gate/device/enroll"): return enrol(body)
        case ("POST", "/api/gate/auth/login/options"): return challenge()
        case ("POST", "/api/gate/auth/login"): return login(body)
        case ("POST", "/api/gate/passkey/recover/start"): return recoverStart(body)
        case ("POST", "/api/gate/passkey/recover/options"): return recoverOptions(body)
        case ("POST", "/api/gate/passkey/recover/complete"): return recoverComplete(body)
        case ("POST", "/api/gate/auth/logout"):
            lock.withLock { _sessionEndsAt = nil }
            return json(200, ["ok": true])
        case ("POST", "/api/core/ask"): return ask(body)
        case ("POST", "/api/gate/push/apns/remove"): return body.isEmpty ? json(200, ["removed": 1]) : (400, Data())
        default: return (404, Data())
        }
    }

    private func json(_ status: Int, _ object: [String: Any]) -> (status: Int, body: Data) {
        (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    private static func iso(_ date: Date) -> String {
        date.formatted(.iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted))
    }

    private func status() -> (status: Int, body: Data) {
        lock.withLock {
            var object: [String: Any] = ["enrolled": registeredSPKI != nil, "revoked": _revoked]
            object["sessionExpiresAt"] = _sessionEndsAt.map(Self.iso) ?? NSNull()
            if let window = _recovery, Date().addingTimeInterval(_offset) < window.expiresAt {
                object["recovery"] = Self.windowObject(window)
            }
            return json(200, object)
        }
    }

    private func passkeys() -> (status: Int, body: Data) {
        let count = lock.withLock { _otherKeys + (registeredSPKI == nil ? 0 : 1) }
        let keys = (0..<count).map { index -> [String: Any] in
            [
                "fingerprint": String(repeating: "\(index)", count: 64), "createdAt": "2026-05-03T09:00:00Z",
                "revokedAt": NSNull(), "current": index == 0, "kind": "device",
            ]
        }
        return json(200, ["passkeys": keys])
    }

    private var currentChallenge: String {
        lock.withLock {
            challengeCounter += 1
            return independentBase64URLEncode(Data("challenge-\(challengeCounter)".utf8))
        }
    }

    private func challenge() -> (status: Int, body: Data) {
        json(200, ["challenge": currentChallenge, "rpId": origin.rpId, "expiresAt": Self.iso(Date().addingTimeInterval(300))])
    }

    private func refuse() -> (status: Int, body: Data) {
        json(403, ["error": ["code": "verification_failed", "message": "Verification failed."]])
    }

    private func enrol(_ body: [String: Any]) -> (status: Int, body: Data) {
        guard !lock.withLock({ _rejectEnrolment }),
              let registration = body["registration"] as? [String: String],
              let publicKey = registration["publicKey"].flatMap(independentBase64URLDecode)
        else { return refuse() }
        guard check(type: "eido.device.create", fields: registration, spki: publicKey) else { return refuse() }
        guard registration["credentialId"] == independentBase64URLEncode(Data(SHA256.hash(data: publicKey))) else {
            record("credentialId is not the hash of the SPKI")
            return refuse()
        }
        let sessionEnds = Date().addingTimeInterval(12 * 3600)
        return lock.withLock {
            registeredSPKI = publicKey
            _sessionEndsAt = sessionEnds
            var object: [String: Any] = ["expiresAt": Self.iso(sessionEnds)]
            if let key = _recoveryKey { object["recoveryKey"] = key }
            return json(200, object)
        }
    }

    private static func windowObject(_ window: (startedAt: Date, maturesAt: Date, expiresAt: Date)) -> [String: Any] {
        ["startedAt": iso(window.startedAt), "maturesAt": iso(window.maturesAt), "expiresAt": iso(window.expiresAt)]
    }

    /// The gate's recovery rules: the active key only, one recovery at a time, 24 hours' delay,
    /// then 24 hours to complete. Every refusal is the same 403.
    private func recoverStart(_ body: [String: Any]) -> (status: Int, body: Data) {
        lock.withLock {
            let now = Date().addingTimeInterval(_offset)
            if let window = _recovery, now >= window.expiresAt { _recovery = nil }
            guard body["recoveryKey"] as? String == _activeRecoveryKey, _recovery == nil else { return refuse() }
            let window = (startedAt: now, maturesAt: now.addingTimeInterval(86_400), expiresAt: now.addingTimeInterval(172_800))
            _recovery = window
            return json(200, Self.windowObject(window))
        }
    }

    private func recoveryReady(_ body: [String: Any]) -> Bool {
        lock.withLock {
            let now = Date().addingTimeInterval(_offset)
            guard body["recoveryKey"] as? String == _activeRecoveryKey, let window = _recovery else { return false }
            return now >= window.maturesAt && now < window.expiresAt
        }
    }

    private func recoverOptions(_ body: [String: Any]) -> (status: Int, body: Data) {
        recoveryReady(body) ? challenge() : refuse()
    }

    private func recoverComplete(_ body: [String: Any]) -> (status: Int, body: Data) {
        guard recoveryReady(body),
              let registration = body["deviceRegistration"] as? [String: String],
              let publicKey = registration["publicKey"].flatMap(independentBase64URLDecode)
        else { return refuse() }
        guard check(type: "eido.device.create", fields: registration, spki: publicKey) else { return refuse() }
        guard registration["credentialId"] == independentBase64URLEncode(Data(SHA256.hash(data: publicKey))) else {
            record("credentialId is not hash SPKI")
            return refuse()
        }
        return lock.withLock {
            let sessionEnds = Date().addingTimeInterval(_offset + 12 * 3600)
            registeredSPKI = publicKey
            _sessionEndsAt = sessionEnds
            _recovery = nil
            _activeRecoveryKey = "RK-TEST-0002"
            return json(200, ["expiresAt": Self.iso(sessionEnds), "recoveryKey": _activeRecoveryKey])
        }
    }

    private func login(_ body: [String: Any]) -> (status: Int, body: Data) {
        guard !lock.withLock({ _rejectLogin }),
              let assertion = body["assertion"] as? [String: String],
              let spki = lock.withLock({ registeredSPKI })
        else { return refuse() }
        guard check(type: "eido.device.login", fields: assertion, spki: spki) else { return refuse() }
        let sessionEnds = now.addingTimeInterval(12 * 3600)
        lock.withLock { _sessionEndsAt = sessionEnds }
        return json(200, ["expiresAt": Self.iso(sessionEnds)])
    }

    private func ask(_ body: [String: Any]) -> (status: Int, body: Data) {
        let (status, reply) = lock.withLock { (_askStatus, _askBody) }
        lock.withLock {
            _askQuestions.append(body["question"] as? String ?? "")
            _spokenFlags.append(body["spoken"] as? Bool)
        }
        return (status, Data(reply.utf8))
    }

    private func record(_ violation: String) { lock.withLock { _violations.append(violation) } }

    /// The gate's checks on a signed ceremony. A failure is recorded and the request refused.
    private func check(type: String, fields: [String: String], spki: Data) -> Bool {
        guard let clientData = fields["clientDataJSON"].flatMap(independentBase64URLDecode),
              let authData = fields["authenticatorData"].flatMap(independentBase64URLDecode),
              let signature = fields["signature"].flatMap(independentBase64URLDecode),
              let parsed = try? JSONSerialization.jsonObject(with: clientData) as? [String: String]
        else { record("malformed ceremony"); return false }
        guard parsed["type"] == type else { record("type \(parsed["type"] ?? "-")"); return false }
        guard parsed["origin"] == origin.string else { record("origin \(parsed["origin"] ?? "-")"); return false }
        guard let challenge = parsed["challenge"], independentBase64URLDecode(challenge) != nil else {
            record("challenge"); return false
        }
        guard authData.count == 37, authData.prefix(32) == Data(SHA256.hash(data: Data(origin.rpId.utf8))),
              authData[32] == 0x05, authData.suffix(4) == Data(repeating: 0, count: 4)
        else { record("authenticatorData"); return false }
        guard let key = try? P256.Signing.PublicKey(derRepresentation: spki),
              let der = try? P256.Signing.ECDSASignature(derRepresentation: signature),
              key.isValidSignature(der, for: authData + Data(SHA256.hash(data: clientData)))
        else { record("signature"); return false }
        lock.withLock { _verifiedTypes.append(type) }
        return true
    }
}
