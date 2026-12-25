import Compression
import CryptoKit
import Foundation
import SQLite3
import Testing

@testable import Eido

/// The vectors the gate and core are tested with (`packages/schemas/vectors/pocket-vectors.json`).
struct PocketVectors: Decodable {
    struct RFC: Decodable {
        let info, recipientPrivateKey, enc, aad, plaintext, ciphertext: String
    }
    struct Device: Decodable {
        let privateKey, publicKey, credentialId: String
        let generation: Int
    }
    struct Sealed: Decodable { let info, plaintext, sealed: String }
    struct File: Decodable {
        let name, sealed, sha256: String
        let plaintext: String?
    }

    let hpke: RFC
    let device: Device
    let grant, waiting: Sealed
    let manifest, part: File

    private final class BundleMarker {}

    static func load() throws -> PocketVectors {
        let url = try #require(Bundle(for: BundleMarker.self).url(forResource: "pocket-vectors", withExtension: "json"))
        return try JSONDecoder().decode(PocketVectors.self, from: Data(contentsOf: url))
    }

    func bytes(_ text: String) throws -> Data { try #require(independentBase64URLDecode(text)) }

    static func hex(_ text: String) throws -> Data {
        var bytes = Data()
        var rest = Substring(text)
        while !rest.isEmpty {
            bytes.append(try #require(UInt8(rest.prefix(2), radix: 16)))
            rest = rest.dropFirst(2)
        }
        return bytes
    }

    /// The vectors' iPhone, in software.
    func key() throws -> SoftwarePocketKey {
        SoftwarePocketKey(try P256.KeyAgreement.PrivateKey(rawRepresentation: bytes(device.privateKey)))
    }

    /// The content key inside the grant, read here without the app's code.
    func contentKey() throws -> SymmetricKey {
        let fields = try JSONSerialization.jsonObject(with: Data(grant.plaintext.utf8)) as? [String: String]
        return SymmetricKey(data: try bytes(try #require(fields?["key"])))
    }

    /// A store that holds the vectors' copy, collected and whole.
    func store(at now: Date) async throws -> PocketStore {
        let store = PocketStore.temporary()
        try await store.adopt(
            PocketOffer(
                credentialId: device.credentialId, generation: device.generation, maxAgeDays: 30,
                sealed: bytes(grant.sealed)),
            ticket: Data(repeating: 7, count: 32), at: now)
        let files = try [manifest.sealed, waiting.sealed, part.sealed].map(bytes)
        let blobs = files.map { PocketBlob(sha256: independentSHA256($0), bytes: $0.count) }
        let index = PocketIndex(
            format: 1, credentialId: device.credentialId, generation: device.generation, seq: 12,
            builtAt: "2026-12-24T12:00:00.000Z", manifest: blobs[0], waiting: blobs[1], parts: [blobs[2]])
        _ = try await store.begin(index)
        for (blob, file) in zip(blobs, files) {
            #expect(try await store.add(file, to: blob, at: 0, generation: device.generation))
        }
        try await store.finish(index)
        return store
    }
}

func independentSHA256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

extension PocketStore {
    /// A store of its own in the temporary folder, with the ticket in memory.
    static func temporary() -> PocketStore {
        PocketStore(
            folder: FileManager.default.temporaryDirectory.appending(path: "pocket-\(UUID().uuidString)"),
            ticket: MemorySecret())
    }
}

/// A clock a test moves.
final class PocketClock: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Date

    init(_ time: Date) { self.time = time }
    var now: Date { lock.withLock { time } }
    func move(by seconds: TimeInterval) { lock.withLock { time.addTimeInterval(seconds) } }
    func set(_ next: Date) { lock.withLock { time = next } }
}

/// One item of a made-up part, in the columns of the format.
struct PocketTestItem {
    var ref: String
    var at: String?
    var ends: String?
    var title: String?
    var who: String?
    var body: String?
    var thread: String?
    var shown = "every"
    var source = "gmail"
    var facts = "{}"
}

/// Builds the files of a copy the way the format says, without the app's code.
enum PocketPress {
    static let schema = """
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE items (
          id INTEGER PRIMARY KEY, area TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
          at TEXT, ends TEXT, title TEXT, who TEXT, body TEXT, thread TEXT,
          shown TEXT NOT NULL CHECK (shown IN ('every','about','who','count')), facts TEXT NOT NULL);
        CREATE INDEX items_at ON items(at); CREATE INDEX items_thread ON items(thread);
        CREATE VIRTUAL TABLE items_fts USING fts5(title, who, body, content='items', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        """

    /// A part as a SQLite file. `extra` is SQL that a part should not have.
    static func database(name: String, items: [PocketTestItem], extra: String = "") throws -> Data {
        var opened: OpaquePointer?
        try #require(sqlite3_open(":memory:", &opened) == SQLITE_OK)
        let db = try #require(opened)
        defer { sqlite3_close(db) }
        func text(_ value: String?) -> String {
            value.map { "'" + $0.replacingOccurrences(of: "'", with: "''") + "'" } ?? "NULL"
        }
        let area = name.split(separator: "/")[0]
        var sql = schema + "INSERT INTO meta VALUES ('format', '1'), ('name', \(text(name)));"
        for item in items {
            let values = [
                item.at, item.ends, item.title, item.who, item.body, item.thread, item.shown, item.facts,
            ].map(text).joined(separator: ", ")
            sql += """
                INSERT INTO items (area, source, ref, at, ends, title, who, body, thread, shown, facts) \
                VALUES ('\(area)', \(text(item.source)), \(text(item.ref)), \(values));
                """
        }
        sql += "INSERT INTO items_fts(items_fts) VALUES ('rebuild');" + extra
        var problem: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &problem) == SQLITE_OK else {
            Issue.record("\(problem.map { String(cString: $0) } ?? "no reason")")
            return Data()
        }
        var size: Int64 = 0
        let bytes = try #require(sqlite3_serialize(db, "main", &size, 0))
        defer { sqlite3_free(bytes) }
        return Data(bytes: bytes, count: Int(size))
    }

    /// Raw DEFLATE, then AES-256-GCM with the nonce in front.
    static func seal(_ data: Data, key: SymmetricKey, aad: String) throws -> Data {
        let packed = try (data as NSData).compressed(using: .zlib) as Data
        return try #require(AES.GCM.seal(packed, using: key, authenticating: Data(aad.utf8)).combined)
    }

    static func hpke(_ text: String, info: String, to point: Data) throws -> Data {
        var sender = try HPKE.Sender(
            recipientKey: P256.KeyAgreement.PublicKey(x963Representation: point),
            ciphersuite: .P256_SHA256_AES_GCM_256, info: Data(info.utf8))
        let sealed = try sender.seal(Data(text.utf8))
        return sender.encapsulatedKey + sealed
    }
}

/// A Mac that makes copies, hands them out and takes what comes back, held to the shared format. It
/// checks the ticket, answers ranges, and verifies every signature the way the gate does.
final class PocketMac: HTTPTransport, @unchecked Sendable {
    static let origin = "https://eido.example.invalid:8443"

    enum Mood: Sendable { case usual, offline, busy, unknownTicket, otherGone }

    struct Copy {
        let credentialId: String
        let point: Data
        let generation: Int
        let key = SymmetricKey(size: .bits256)
        let ticket = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        var isOn = true
    }

    /// A change that waits, with the nonce the phone was given for it.
    struct Proposal {
        let id: String
        var kind = "email.send"
        var payload: String
        var nonce = independentBase64URLEncode(Data(repeating: 9, count: 32))
        /// What the gate's record says of it.
        var steps: [[String: String]] = []
        var isPending = true
        var lapsesAt: String?
    }

    private let lock = NSLock()
    private let spki: Data
    let credentialId: String
    private var mood = Mood.usual
    private var copies: [Copy] = []
    private var files: [String: Data] = [:]
    private var index: [String: Any]?
    private var asked: String?
    private var prepared: (publicKey: String, payload: String, nonce: String)?
    private var proposals: [String: Proposal] = [:]
    private var drafts: [String: [String: Any]] = [:]
    private var draftAnswer: (@Sendable (String) -> (Int, String))?
    private var _requests: [URLRequest] = []
    private var _executed: [String] = []
    private var breaks: [String: Int] = [:]
    private var lostAnswers = 0
    private var _disabled: [String] = []
    /// Sent as whole files even when a range was asked for.
    private var ignoresRanges = false

    init(signer: SoftwareSigner) throws {
        spki = try #require(WireFormat.spki(x963PublicKey: signer.publicKey()))
        credentialId = independentBase64URLEncode(Data(SHA256.hash(data: spki)))
    }

    // MARK: What a test sets and sees

    func set(_ mood: Mood) { lock.withLock { self.mood = mood } }
    func sendWholeFiles() { lock.withLock { ignoresRanges = true } }
    /// The next answers to a change are lost after the Mac did it.
    func loseAnswers(_ count: Int) { lock.withLock { lostAnswers = count } }
    /// The connection breaks once `bytes` of this file were sent.
    func breakOff(_ sha256: String, after bytes: Int) { lock.withLock { breaks[sha256] = bytes } }
    func answerDrafts(_ answer: @escaping @Sendable (String) -> (Int, String)) { lock.withLock { draftAnswer = answer } }
    func forgetFile(_ sha256: String) { lock.withLock { files[sha256] = nil } }

    var requests: [URLRequest] { lock.withLock { _requests } }
    func paths(_ part: String) -> [String] { requests.compactMap { $0.url?.path }.filter { $0.contains(part) } }
    var executed: [String] { lock.withLock { _executed } }
    var disabled: [String] { lock.withLock { _disabled } }
    var draftIds: [String] { lock.withLock { drafts.keys.sorted() } }
    func draft(_ id: String) -> [String: Any]? { lock.withLock { drafts[id] } }
    var generation: Int { lock.withLock { copies.last?.generation ?? 0 } }

    /// The owner turns the copy on with a passkey on the Mac.
    @discardableResult
    func turnOn(point: Data) -> Copy {
        lock.withLock {
            for place in copies.indices { copies[place].isOn = false }
            let copy = Copy(credentialId: credentialId, point: point, generation: copies.count + 1)
            copies.append(copy)
            asked = nil
            index = nil
            return copy
        }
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

    /// Publishes a copy of these parts. A part named in `swapped` gets the file of the other one.
    @discardableResult
    func publish(
        _ parts: [(name: String, items: [PocketTestItem])], seq: Int, waiting: [Proposal] = [], swapped: Bool = false
    ) throws -> [String] {
        let copy = try #require(lock.withLock { copies.last })
        let place = "\(copy.credentialId)|\(copy.generation)"
        var listed: [[String: Any]] = []
        var sealed: [Data] = []
        for part in parts {
            sealed.append(try PocketPress.seal(
                PocketPress.database(name: part.name, items: part.items), key: copy.key,
                aad: "eido.pocket.v1|part|\(place)|\(part.name)"))
        }
        let hashes = sealed.map(independentSHA256)
        for (number, part) in parts.enumerated() {
            let pieces = part.name.split(separator: "/")
            listed.append([
                "sha256": swapped ? hashes[hashes.count - 1 - number] : hashes[number], "name": part.name,
                "area": String(pieces[0]), "month": String(pieces[1]), "items": part.items.count,
            ])
        }
        let areas = Set(listed.compactMap { $0["area"] as? String }).sorted().map { area -> [String: Any] in
            ["area": area, "items": 1]
        }
        let manifest = try PocketPress.seal(
            JSONSerialization.data(withJSONObject: [
                "format": 1, "generation": copy.generation, "seq": seq, "builtAt": "2026-12-24T12:00:00.000Z",
                "areas": areas, "parts": listed,
            ] as [String: Any]),
            key: copy.key, aad: "eido.pocket.v1|manifest|\(place)|manifest")
        let items = waiting.map { proposal -> [String: Any] in
            var fields: [String: Any] = [
                "intentId": proposal.id, "kind": proposal.kind, "origin": "task", "state": "pending",
                "payload": proposal.payload, "payloadHash": independentSHA256(Data(proposal.payload.utf8)),
                "nonce": proposal.nonce, "documentIds": [String](), "confirm": "passkey",
            ]
            fields["lapsesAt"] = proposal.lapsesAt
            return fields
        }
        let letter = try JSONSerialization.data(withJSONObject: [
            "format": 1, "at": "2026-12-24T12:00:00.000Z", "items": items,
        ] as [String: Any])
        let sealedLetter = try PocketPress.hpke(
            String(decoding: letter, as: UTF8.self), info: "eido.pocket.v1|waiting|\(place)", to: copy.point)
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

    /// Something happened to a proposal while the phone was away.
    func settle(_ id: String, to state: String, actor: String = "system", reason: String? = nil) {
        lock.withLock {
            proposals[id]?.isPending = state == "pending"
            var step = ["at": "2026-12-24T13:00:00.000Z", "to": state, "actor": actor]
            step["reason"] = reason
            proposals[id]?.steps.append(step)
        }
    }

    // MARK: The Mac

    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        throw URLError(.unsupportedURL)
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        return try lock.withLock {
            _requests.append(request)
            guard mood != .offline else { throw URLError(.cannotConnectToHost) }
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
        if path.hasPrefix("/api/core/pocket/index") || path.hasPrefix("/api/core/pocket/blobs/") {
            return collected(path, request, &headers)
        }
        switch path {
        case "/api/gate/pocket/mine": return json(200, try mine())
        case "/api/gate/pocket/request/prepare": return prepareRequest(body)
        case "/api/gate/pocket/request": return try takeRequest(body)
        case "/api/gate/pocket/disable":
            _disabled.append(body["fingerprint"] as? String ?? "")
            for place in copies.indices { copies[place].isOn = false }
            asked = nil
            return json(200, ["devices": [String]()])
        case "/api/core/pocket/drafts": return try takeDraft(body)
        default:
            let parts = path.split(separator: "/").map(String.init)
            guard parts.count == 5, parts[2] == "approvals", let proposal = proposals[parts[3]] else { return refuse(404, "not_found") }
            if parts[4] == "history" {
                let steps = [["at": "2026-12-24T11:00:00.000Z", "to": "pending", "actor": "policy"]] + proposal.steps
                return json(200, ["intentId": proposal.id, "entries": steps])
            }
            return try decide(proposal, body)
        }
    }

    private func collected(_ path: String, _ request: URLRequest, _ headers: inout [String: String]) -> (Int, Data) {
        let given = request.value(forHTTPHeaderField: "Authorization")
        guard let copy = copies.first(where: { given == "Pocket " + independentBase64URLEncode($0.ticket) }), mood != .unknownTicket
        else { return refuse(401, "unauthorized") }
        guard copy.isOn else { return refuse(410, "pocket_off") }
        guard mood != .otherGone else { return refuse(410, "gone") }
        guard mood != .busy, let index else { return refuse(503, "busy") }
        if path.hasSuffix("/index") { return json(200, index) }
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
        if asked != nil { return ["state": "waiting"] }
        guard let copy = copies.last else { return ["state": "off"] }
        guard copy.isOn else { return ["state": "off", "generation": copy.generation] }
        return [
            "state": "on", "generation": copy.generation, "maxAgeDays": 30,
            "sealed": independentBase64URLEncode(try grant(copy)),
        ]
    }

    private func prepareRequest(_ body: [String: Any]) -> (Int, Data) {
        guard let publicKey = body["publicKey"] as? String, let point = independentBase64URLDecode(publicKey) else {
            return refuse(400, "invalid_request")
        }
        let payload = #"{"action":"pocket.request","credentialId":"\#(credentialId)","publicKeySha256":"\#(independentSHA256(point))"}"#
        let nonce = independentBase64URLEncode(Data(repeating: 3, count: 32))
        prepared = (publicKey, payload, nonce)
        return json(200, [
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
        else { return refuse(403, "verification_failed") }
        asked = prepared.publicKey
        self.prepared = nil
        if lostAnswers > 0 {
            lostAnswers -= 1
            throw URLError(.networkConnectionLost)
        }
        return json(200, ["state": "waiting"])
    }

    private func takeDraft(_ body: [String: Any]) throws -> (Int, Data) {
        let id = body["id"] as? String ?? ""
        drafts[id] = body
        if lostAnswers > 0 {
            lostAnswers -= 1
            throw URLError(.networkConnectionLost)
        }
        if let draftAnswer {
            let (status, text) = draftAnswer(id)
            return (status, Data(text.utf8))
        }
        return json(200, ["id": id, "status": "proposed", "intentId": "intent-\(id.prefix(4))", "tier": "passkey", "state": "pending"])
    }

    /// Checks a decision against what it holds: the hash of its own payload, the id and the carried nonce.
    private func decide(_ proposal: Proposal, _ body: [String: Any]) throws -> (Int, Data) {
        guard proposal.isPending else { return refuse(409, "already_decided") }
        let isYes = body["decision"] as? String == "approved"
        if isYes {
            let hash = independentSHA256(Data(proposal.payload.utf8))
            let text = #"["\#(hash)","\#(proposal.id)","\#(proposal.nonce)"]"#
            guard copies.last?.isOn == true, body["nonce"] as? String == proposal.nonce,
                  let assertion = body["assertion"] as? [String: String],
                  verifies(assertion, over: independentBase64URLEncode(Data(SHA256.hash(data: Data(text.utf8)))))
            else { return refuse(403, "verification_failed") }
            _executed.append(proposal.id)
        }
        proposals[proposal.id]?.isPending = false
        let at = "2026-12-24T14:00:00.000Z"
        proposals[proposal.id]?.steps += isYes
            ? [["at": at, "to": "approved", "actor": "approver"], ["at": at, "to": "executed", "actor": "executor"]]
            : [["at": at, "to": "rejected", "actor": "approver"]]
        if lostAnswers > 0 {
            lostAnswers -= 1
            throw URLError(.networkConnectionLost)
        }
        var answer = ["intentId": proposal.id, "state": isYes ? "approved" : "rejected"]
        if isYes { answer["execution"] = "executed" }
        return json(200, answer)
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

    private func json(_ status: Int, _ object: [String: Any]) -> (Int, Data) {
        (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    private func refuse(_ status: Int, _ code: String) -> (Int, Data) {
        json(status, ["error": ["code": code, "message": "No."]])
    }
}
