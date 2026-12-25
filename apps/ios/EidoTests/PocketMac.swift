import CryptoKit
import Foundation
import Testing

@testable import Eido

/// A Mac that makes copies, hands them out and takes what comes back, held to the shared format. It
/// checks the ticket, answers ranges, and verifies every signature the way the gate does.
final class PocketMac: HTTPTransport, @unchecked Sendable {
    static let origin = "https://eido.example.invalid:8443"

    /// What every request gets instead of its answer.
    enum Mood: Sendable, Equatable {
        case usual, offline
        /// A refusal of this status and code.
        case refusing(Int, String)
        /// The copy is off, said of another ticket than the one that was shown, or of none.
        case offForAnother, offWithoutTicket
    }

    struct Copy: Sendable {
        let credentialId: String
        let point: Data
        let generation: Int
        let key = SymmetricKey(size: .bits256)
        let ticket = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        var isOn = true
    }

    /// A change that waits, with the nonce the phone was given for it.
    struct Proposal: Sendable {
        let id: String
        var kind = "email.send"
        var payload = #"{"args":{"body":"Yes","subject":"Tap","to":["ada@example.com"]},"kind":"email.send"}"#
        var nonce = independentBase64URLEncode(Data(repeating: 9, count: 32))
        var mayHaveRun = false
        /// The gate refuses the yes with this reason: `copy_off`, `device_revoked` or `restored`.
        var ended: String?
        /// A refusal in place of a decision, as when its time is up.
        var refusal: (status: Int, code: String)?
        var isPending = true
        var how = "approved"
        var replacedBy: String?
        /// The nonce of the yes that approved it.
        var approvedWith: String?
        var steps: [[String: String]] = []
    }

    private let lock = NSLock()
    private let spki: Data
    let credentialId: String
    private var mood = Mood.usual
    private var copies: [Copy] = []
    private var files: [String: Data] = [:]
    private var index: [String: Any]?
    private var asked: String?
    private var askedAgain = false
    private var prepared: (publicKey: String, payload: String, nonce: String)?
    private var proposals: [String: Proposal] = [:]
    private var drafts: [String: [String: Any]] = [:]
    private var draftAnswer: (@Sendable (String) -> (Int, String))?
    private var log = ["seq-1"]
    private var _requests: [URLRequest] = []
    private var _executed: [String] = []
    private var _turnedDown: [String] = []
    private var _disabled: [String] = []
    private var _meetings: [[String: Any]?] = []
    private var _unanswered: [[String]] = []
    /// The iPhone has met the gate since it started.
    private var hasMet = false
    private var breaks: [String: Int] = [:]
    private var lostAnswers = 0
    private var ignoresRanges = false
    private var saysHow = true
    private var saysExecution = true
    private var isSessionOver = false
    private var beforeAnswering: (@Sendable (String) async -> Void)?

    init(signer: SoftwareSigner) throws {
        spki = try #require(WireFormat.spki(x963PublicKey: signer.publicKey()))
        credentialId = independentBase64URLEncode(Data(SHA256.hash(data: spki)))
    }

    // MARK: What a test sets and sees

    func set(_ mood: Mood) { lock.withLock { self.mood = mood } }
    func endSession() { lock.withLock { isSessionOver = true } }
    /// Sends whole files even when a range was asked for.
    func sendWholeFiles() { lock.withLock { ignoresRanges = true } }
    /// The next answers to something sent are lost after the Mac did it.
    func loseAnswers(_ count: Int) { lock.withLock { lostAnswers = count } }
    /// The connection breaks once `bytes` of this file were sent. Nil mends it.
    func breakOff(_ sha256: String, after bytes: Int?) { lock.withLock { breaks[sha256] = bytes } }
    func answerDrafts(_ answer: @escaping @Sendable (String) -> (Int, String)) { lock.withLock { draftAnswer = answer } }
    func forgetFile(_ sha256: String) { lock.withLock { files[sha256] = nil } }
    /// Runs while a request is on its way, before the Mac looks at it.
    func before(_ work: @escaping @Sendable (String) async -> Void) { lock.withLock { beforeAnswering = work } }
    /// A gate that does not say how a proposal was decided, only that it was.
    func keepHowToItself() { lock.withLock { saysHow = false } }
    /// The gate stops and starts again, on the database it had.
    func restart() { lock.withLock { hasMet = false } }
    func keepExecutionToItself() { lock.withLock { saysExecution = false } }

    /// The gate runs from an older copy of its database: it has none of the rows it wrote since.
    func goBack() {
        lock.withLock {
            log = ["older-1", "older-2", "older-3"]
            hasMet = false
            for id in proposals.keys { proposals[id]?.ended = "restored" }
        }
    }

    var requests: [URLRequest] { lock.withLock { _requests } }
    func paths(_ part: String) -> [String] { requests.compactMap { $0.url?.path }.filter { $0.contains(part) } }
    var executed: [String] { lock.withLock { _executed } }
    var turnedDown: [String] { lock.withLock { _turnedDown } }
    var disabled: [String] { lock.withLock { _disabled } }
    var draftIds: [String] { lock.withLock { drafts.keys.sorted() } }
    func draft(_ id: String) -> [String: Any]? { lock.withLock { drafts[id] } }
    /// The row each meeting named, as `seq`. Nil when it had seen none.
    var meetings: [Int?] { lock.withLock { _meetings.map { $0?["seq"] as? Int } } }
    /// The nonces each meeting named as sent without an answer.
    var unanswered: [[String]] { lock.withLock { _unanswered } }

    /// The owner turns the copy on with a passkey on the Mac.
    @discardableResult
    func turnOn(point: Data) -> Copy {
        lock.withLock {
            for place in copies.indices { copies[place].isOn = false }
            let copy = Copy(credentialId: credentialId, point: point, generation: 1_798_000_000 + copies.count)
            copies.append(copy)
            asked = nil
            askedAgain = false
            index = nil
            return copy
        }
    }

    /// The same for the key this iPhone asked with.
    @discardableResult
    func allow() throws -> Copy {
        turnOn(point: try #require(lock.withLock { asked }.flatMap(independentBase64URLDecode)))
    }

    func turnOff() { lock.withLock { for place in copies.indices { copies[place].isOn = false } } }

    func offer(_ copy: Copy, maxAgeDays: Int = 30) throws -> PocketOffer {
        PocketOffer(
            credentialId: copy.credentialId, generation: copy.generation, maxAgeDays: maxAgeDays, sealed: try grant(copy))
    }

    private func grant(_ copy: Copy) throws -> Data {
        let key = copy.key.withUnsafeBytes { independentBase64URLEncode(Data($0)) }
        return try PocketPress.hpke(
            #"{"key":"\#(key)","ticket":"\#(independentBase64URLEncode(copy.ticket))"}"#,
            info: "eido.pocket.v1|key|\(copy.credentialId)|\(copy.generation)", to: copy.point)
    }

    typealias Part = (name: String, items: [PocketTestItem])

    /// Publishes a copy of these parts and returns the hashes of their files. With `swapped` the list names
    /// each part's file as the one of its counterpart.
    @discardableResult
    func publish(_ parts: [Part], seq: Int, waiting: [Proposal] = [], swapped: Bool = false) throws -> [String] {
        let copy = try #require(lock.withLock { copies.last })
        let place = "\(copy.credentialId)|\(copy.generation)"
        let sealed = try parts.map { part in
            try PocketPress.seal(
                PocketPress.database(name: part.name, items: part.items), key: copy.key,
                aad: "eido.pocket.v1|part|\(place)|\(part.name)")
        }
        let hashes = sealed.map(independentSHA256)
        var listed: [[String: Any]] = []
        for (number, part) in parts.enumerated() {
            let pieces = part.name.split(separator: "/")
            listed.append([
                "sha256": hashes[swapped ? hashes.count - 1 - number : number], "name": part.name,
                "area": String(pieces[0]), "month": String(pieces[1]), "items": part.items.count,
            ])
        }
        let areas = Set(parts.map { String($0.name.prefix { $0 != "/" }) }).sorted()
        let list: [String: Any] = [
            "format": 1, "generation": copy.generation, "seq": seq, "builtAt": "2026-12-24T12:00:00.000Z",
            "areas": areas.map { ["area": $0, "items": 1] as [String: Any] }, "parts": listed,
        ]
        let manifest = try PocketPress.seal(
            JSONSerialization.data(withJSONObject: list), key: copy.key,
            aad: "eido.pocket.v1|manifest|\(place)|manifest")
        let letter: [String: Any] = [
            "format": 1, "at": "2026-12-24T12:00:00.000Z", "leftOut": 2, "onMac": 1, "items": waiting.map(Self.card),
        ]
        let sealedLetter = try PocketPress.hpke(
            String(decoding: JSONSerialization.data(withJSONObject: letter), as: UTF8.self),
            info: "eido.pocket.v1|waiting|\(place)", to: copy.point)
        func blob(_ data: Data) -> [String: Any] { ["sha256": independentSHA256(data), "bytes": data.count] }
        lock.withLock {
            for file in sealed + [manifest, sealedLetter] { files[independentSHA256(file)] = file }
            for proposal in waiting { proposals[proposal.id] = proposal }
            index = [
                "format": 1, "credentialId": copy.credentialId, "generation": copy.generation, "seq": seq,
                "builtAt": "2026-12-24T12:00:00.000Z", "manifest": blob(manifest), "waiting": blob(sealedLetter),
                "parts": sealed.map(blob),
            ]
        }
        return hashes
    }

    private static func card(_ proposal: Proposal) -> [String: Any] {
        var fields: [String: Any] = [
            "intentId": proposal.id, "kind": proposal.kind, "party": "eido", "origin": "task", "state": "pending",
            "payload": proposal.payload, "payloadHash": independentSHA256(Data(proposal.payload.utf8)),
            "nonce": proposal.nonce, "documentIds": [String](), "confirm": "passkey",
        ]
        if proposal.mayHaveRun { fields["mayHaveRun"] = true }
        return fields
    }

    /// Something happened to a proposal while the phone was away.
    func change(_ id: String, _ change: (inout Proposal) -> Void) {
        lock.withLock { if proposals[id] != nil { change(&proposals[id]!) } }
    }

    // MARK: The Mac

    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        throw URLError(.unsupportedURL)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        if let work = lock.withLock({ beforeAnswering }) { await work(request.url?.path ?? "") }
        return try lock.withLock {
            _requests.append(request)
            var headers = ["Content-Type": "application/json"]
            let (status, body) = try answer(request, &headers)
            let url = try #require(request.url)
            let response = try #require(
                HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers))
            return (body, response)
        }
    }

    private func answer(_ request: URLRequest, _ headers: inout [String: String]) throws -> (Int, Data) {
        let path = request.url?.path ?? ""
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch mood {
        case .offline: throw URLError(.cannotConnectToHost)
        case .refusing(let status, let code): return refuse(status, code)
        case .offForAnother: return refuse(410, "pocket_off", ["ticketSha256": String(repeating: "0", count: 64)])
        case .offWithoutTicket: return refuse(410, "pocket_off")
        case .usual: break
        }
        if path.hasPrefix("/api/core/pocket/index") || path.hasPrefix("/api/core/pocket/blobs/") {
            return collected(path, request, &headers)
        }
        if path == "/api/gate/passkey/status" {
            var status: [String: Any] = ["enrolled": true, "revoked": false]
            if !isSessionOver { status["sessionExpiresAt"] = "2027-06-01T00:00:00.000Z" }
            return say(200, status)
        }
        guard !isSessionOver else { return say(401, ["code": "unauthenticated"]) }
        switch path {
        case "/api/gate/pocket/mine": return say(200, try mine())
        case "/api/gate/pocket/request/prepare": return prepareRequest(body)
        case "/api/gate/pocket/request": return try takeRequest(body)
        case "/api/gate/pocket/meet": return meet(body)
        case "/api/gate/pocket/disable":
            _disabled.append(body["fingerprint"] as? String ?? "")
            for place in copies.indices { copies[place].isOn = false }
            asked = nil
            return say(200, ["devices": [String]()])
        case "/api/core/pocket/drafts": return try takeDraft(body)
        case "/api/gate/executions/not-run":
            let stopped = _executed.map { ["id": $0, "kind": "email.send", "party": "eido", "outcome": "failed", "code": "x", "at": "2026-12-24T14:00:00.000Z"] }
            return say(200, ["items": stopped])
        default:
            let parts = path.split(separator: "/").map(String.init)
            guard parts.count == 5, parts[2] == "approvals", let proposal = proposals[parts[3]] else { return say(404, ["code": "not_found"]) }
            if parts[4] == "history" {
                let steps = [["at": "2026-12-24T11:00:00.000Z", "to": "pending", "actor": "policy"]] + proposal.steps
                return say(200, ["intentId": proposal.id, "entries": steps])
            }
            return try decide(proposal, body)
        }
    }

    private func collected(_ path: String, _ request: URLRequest, _ headers: inout [String: String]) -> (Int, Data) {
        let given = request.value(forHTTPHeaderField: "Authorization")
        guard let copy = copies.first(where: { given == "Pocket " + independentBase64URLEncode($0.ticket) })
        else { return refuse(401, "unauthenticated") }
        guard copy.isOn else { return refuse(410, "pocket_off", ["ticketSha256": independentSHA256(copy.ticket)]) }
        guard let index else { return refuse(503, "busy") }
        if path.hasSuffix("/index") { return say(200, index) }
        let name = String(path.split(separator: "/").last ?? "")
        guard let file = files[name] else { return refuse(404, "not_found") }
        headers["Content-Type"] = "application/octet-stream"
        guard !ignoresRanges, let range = request.value(forHTTPHeaderField: "Range")?.dropFirst("bytes=".count).split(separator: "-"),
              let first = Int(range[0]), let last = Int(range[1]), first < file.count
        else { return (200, file) }
        if let end = breaks[name], first >= end { return refuse(502, "broken") }
        let end = min(last, file.count - 1, (breaks[name] ?? file.count) - 1)
        headers["Content-Range"] = "bytes \(first)-\(end)/\(file.count)"
        return (206, file.subdata(in: first..<(end + 1)))
    }

    private func mine() throws -> [String: Any] {
        guard let copy = copies.last, copy.isOn else {
            if asked != nil { return ["state": "waiting"] }
            return copies.last.map { ["state": "off", "generation": $0.generation] } ?? ["state": "off"]
        }
        var fields: [String: Any] = [
            "state": "on", "generation": copy.generation, "maxAgeDays": 30,
            "sealed": independentBase64URLEncode(try grant(copy)),
        ]
        if askedAgain { fields["askedAgainAt"] = "2026-12-24T13:00:00.000Z" }
        return fields
    }

    /// Whether the log still holds the row this iPhone has seen.
    private func meet(_ body: [String: Any]) -> (Int, Data) {
        guard let seen = body["seen"], let unanswered = body["unanswered"] as? [String], body.count == 2 else {
            return say(400, ["code": "invalid_request"])
        }
        let row = seen as? [String: Any]
        _meetings.append(row)
        _unanswered.append(unanswered)
        // After a start, one that was sent and has left no trace may have run before a backup was put back.
        for (id, proposal) in proposals where !hasMet && proposal.isPending && unanswered.contains(proposal.nonce) {
            proposals[id]?.ended = "restored"
        }
        hasMet = true
        let head: [String: Any] = ["seq": log.count, "rowHash": independentSHA256(Data(log[log.count - 1].utf8))]
        guard let row, let seq = row["seq"] as? Int else { return say(200, ["ok": true, "head": head]) }
        guard log.indices.contains(seq - 1), row["rowHash"] as? String == independentSHA256(Data(log[seq - 1].utf8))
        else { return say(200, ["ok": false, "restored": true, "head": head]) }
        return say(200, ["ok": true, "head": head])
    }

    private func prepareRequest(_ body: [String: Any]) -> (Int, Data) {
        guard let publicKey = body["publicKey"] as? String, let point = independentBase64URLDecode(publicKey) else {
            return say(400, ["code": "invalid_request"])
        }
        let payload = #"{"action":"pocket.request","credentialId":"\#(credentialId)","publicKeySha256":"\#(independentSHA256(point))"}"#
        let nonce = independentBase64URLEncode(Data(repeating: 3, count: 32))
        prepared = (publicKey, payload, nonce)
        return say(200, [
            "id": "request-1", "purpose": "policy.set", "target": "pocket:\(credentialId)", "payload": payload,
            "payloadHash": independentSHA256(Data(payload.utf8)), "nonce": nonce, "challenge": challenge(payload, nonce),
        ])
    }

    private func challenge(_ payload: String, _ nonce: String) -> String {
        let hash = independentSHA256(Data(payload.utf8))
        let text = #"["eido.control.v1","policy.set","pocket:\#(credentialId)","request-1","\#(hash)","\#(nonce)"]"#
        return independentBase64URLEncode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    private func takeRequest(_ body: [String: Any]) throws -> (Int, Data) {
        guard let approval = body["approval"] as? [String: Any], let assertion = approval["assertion"] as? [String: String],
              let prepared, body["publicKey"] as? String == prepared.publicKey, approval["nonce"] as? String == prepared.nonce,
              verifies(assertion, over: challenge(prepared.payload, prepared.nonce))
        else { return say(403, ["code": "verification_failed"]) }
        asked = prepared.publicKey
        askedAgain = copies.last?.isOn == true
        self.prepared = nil
        try loseIfAsked()
        return say(200, try mine())
    }

    private func takeDraft(_ body: [String: Any]) throws -> (Int, Data) {
        let id = body["id"] as? String ?? ""
        drafts[id] = body
        try loseIfAsked()
        if let draftAnswer {
            let (status, text) = draftAnswer(id)
            return (status, Data(text.utf8))
        }
        return say(201, ["id": id, "status": "proposed", "intentId": "intent-\(id.prefix(4))", "tier": "passkey", "state": "pending"])
    }

    /// Checks a decision as the gate does: the state, then the nonce, then the signature over the hash of its
    /// own payload. The very yes that approved it is answered again as done, and runs nothing.
    private func decide(_ proposal: Proposal, _ body: [String: Any]) throws -> (Int, Data) {
        let isYes = body["decision"] as? String == "approved"
        if isYes, !hasMet { return say(409, ["code": "stale", "message": "No."]) }
        guard proposal.isPending else {
            if isYes, let nonce = proposal.approvedWith, body["nonce"] as? String == nonce {
                try loseIfAsked()
                return done(proposal.id, isYes: true)
            }
            var fields = ["code": "already_decided", "message": "No."]
            if saysHow {
                fields["how"] = proposal.how
                fields["replacedBy"] = proposal.replacedBy
            }
            return say(409, fields)
        }
        if let refusal = proposal.refusal { return say(refusal.status, ["code": refusal.code, "message": "No."]) }
        if isYes {
            if let ended = proposal.ended { return say(409, ["code": "yes_ended", "reason": ended, "message": "No."]) }
            let hash = independentSHA256(Data(proposal.payload.utf8))
            let text = #"["\#(hash)","\#(proposal.id)","\#(proposal.nonce)"]"#
            guard body["nonce"] as? String == proposal.nonce, let assertion = body["assertion"] as? [String: String],
                  verifies(assertion, over: independentBase64URLEncode(Data(SHA256.hash(data: Data(text.utf8)))))
            else { return say(403, ["code": "verification_failed"]) }
            _executed.append(proposal.id)
            proposals[proposal.id]?.approvedWith = proposal.nonce
        } else {
            _turnedDown.append(proposal.id)
            proposals[proposal.id]?.how = "turned_down"
        }
        proposals[proposal.id]?.isPending = false
        log.append("\(proposal.id) \(isYes)")
        try loseIfAsked()
        return done(proposal.id, isYes: isYes)
    }

    private func done(_ id: String, isYes: Bool) -> (Int, Data) {
        var answer = ["intentId": id, "state": isYes ? "approved" : "rejected"]
        if isYes, saysExecution { answer["execution"] = "executed" }
        return say(200, answer)
    }

    private func loseIfAsked() throws {
        guard lostAnswers > 0 else { return }
        lostAnswers -= 1
        throw URLError(.networkConnectionLost)
    }

    private func verifies(_ assertion: [String: String], over challenge: String) -> Bool {
        guard let client = assertion["clientDataJSON"].flatMap(independentBase64URLDecode),
              let auth = assertion["authenticatorData"].flatMap(independentBase64URLDecode),
              let signature = assertion["signature"].flatMap(independentBase64URLDecode),
              let fields = try? JSONSerialization.jsonObject(with: client) as? [String: String],
              let key = try? P256.Signing.PublicKey(derRepresentation: spki),
              let der = try? P256.Signing.ECDSASignature(derRepresentation: signature)
        else { return false }
        return fields["type"] == "eido.device.get" && fields["origin"] == Self.origin && fields["challenge"] == challenge
            && assertion["credentialId"] == credentialId
            && key.isValidSignature(der, for: auth + Data(SHA256.hash(data: client)))
    }

    private func say(_ status: Int, _ object: [String: Any]) -> (Int, Data) {
        (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    /// As core refuses. The gate's own refusals have no `error` around them.
    private func refuse(_ status: Int, _ code: String, _ beside: [String: String] = [:]) -> (Int, Data) {
        say(status, ["error": ["code": code, "message": "No."].merging(beside) { first, _ in first }])
    }
}

/// One iPhone and its Mac, with software keys and a clock the test moves.
@MainActor
final class PocketPhone {
    static let start = Date(timeIntervalSince1970: 1_798_200_000)

    let signer = SoftwareSigner(hasKey: true)
    let key = SoftwarePocketKey()
    let draftKey = SoftwarePocketKey()
    let clock = PocketClock(PocketPhone.start)
    let mac: PocketMac
    let session: Session
    private let folder: URL
    private let ticket = MemorySecret()
    private(set) var pocket: Pocket

    init() throws {
        mac = try PocketMac(signer: signer)
        session = try settingsTestSession(mac, signer: signer)
        folder = FileManager.default.temporaryDirectory.appending(path: "pocket-\(UUID().uuidString)")
        pocket = Self.pocket(
            folder: folder, ticket: ticket, key: key, draftKey: draftKey, signer: signer, mac: mac, clock: clock)
    }

    private static func pocket(
        folder: URL, ticket: MemorySecret, key: SoftwarePocketKey, draftKey: SoftwarePocketKey,
        signer: SoftwareSigner, mac: PocketMac, clock: PocketClock
    ) -> Pocket {
        Pocket(
            store: PocketStore(folder: folder, ticket: ticket), key: key, draftKey: draftKey, signer: signer,
            transport: mac, now: { clock.now }, origin: { ServerOrigin(parsing: PocketMac.origin) })
    }

    /// The app was closed, and opens again with what is on disk.
    func relaunch() async {
        pocket = Self.pocket(
            folder: folder, ticket: ticket, key: key, draftKey: draftKey, signer: signer, mac: mac, clock: clock)
        await pocket.load()
    }

    var files: Set<String> { pocket.store.filesOnDisk }
    var hasTicket: Bool { ticket.read() != nil }

    /// A copy of these parts, turned on, taken into use and whole. It is closed.
    @discardableResult
    func turnOn(_ parts: [PocketMac.Part], waiting: [PocketMac.Proposal] = []) async throws -> PocketMac.Copy {
        if !key.hasKey() { _ = try await key.createKey() }
        let copy = try mac.turnOn(point: key.publicKey())
        try mac.publish(parts, seq: 20, waiting: waiting)
        await pocket.meet(session)
        try await pocket.accept()
        #expect(pocket.standing == .on)
        return copy
    }

    /// What waits in the open copy, by its id.
    func waiting(_ id: String) async throws -> PocketWaiting {
        let list = try await pocket.library?.waiting()
        return try #require(list?.items.first { $0.intentId == id })
    }
}
