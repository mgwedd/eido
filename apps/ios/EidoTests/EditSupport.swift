import CryptoKit
import Foundation
import Testing

@testable import Eido

func editJSON(_ text: String) throws -> JSONValue { try StrictJSON.parse(text) }

func editZone(_ identifier: String) throws -> TimeZone { try #require(TimeZone(identifier: identifier)) }

func editHash(_ text: String) -> String {
    SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
}

/// A proposal as the gate sends it, with the hash computed here.
func editChecked(_ payload: String, id: String = "edit-1", confirm: String? = nil) throws -> CheckedApproval {
    let kind = try #require(try editJSON(payload)["kind"]?.string)
    return try CheckedApproval(PreparedApproval(
        intentId: id, kind: kind, party: "eido", origin: "task", payload: payload, payloadHash: editHash(payload), nonce: "n",
        documentIds: [], editedFrom: nil, rationale: nil, rationaleFrom: nil, injection: nil, confirm: confirm))
}

/// Plays the gate and core for the edit form and the confirm card, and keeps what it was sent.
final class EditServer: @unchecked Sendable {
    private struct Failure {
        let status: Int
        let code: String
    }

    private let lock = NSLock()
    private var failures: [String: Failure] = [:]
    private var silent: Set<String> = []
    private var stored: String?

    /// Requests whose path ends in `end` are refused.
    func refuse(_ end: String, status: Int, code: String) {
        lock.withLock { failures[end] = Failure(status: status, code: code) }
    }
    /// Requests whose path ends in `end` get no answer.
    func silence(_ end: String, _ isSilent: Bool = true) {
        lock.withLock { if isSilent { silent.insert(end) } else { silent.remove(end) } }
    }
    /// The gate keeps this in place of what it is sent.
    func store(_ payload: String) { lock.withLock { stored = payload } }

    lazy var transport = FakeTransport { [self] request in try lock.withLock { try answer(request) } }

    private func answer(_ request: URLRequest) throws -> (status: Int, body: Data) {
        let path = request.url?.path ?? ""
        let end = path.split(separator: "/").last.map(String.init) ?? ""
        if silent.contains(end) { throw URLError(.timedOut) }
        if let failure = failures[end] {
            return try reply(failure.status, ["error": ["code": failure.code, "message": "No."]])
        }
        let body = try request.httpBody.map { try JSONSerialization.jsonObject(with: $0) as? [String: Any] ?? [:] } ?? [:]
        switch end {
        case "edit":
            let intent = body["intent"] as? [String: Any] ?? [:]
            let kind = intent["kind"] as? String ?? ""
            let sent = try JSONSerialization.data(withJSONObject: intent, options: [.sortedKeys])
            let payload = stored ?? String(decoding: sent, as: UTF8.self)
            return try reply(200, [
                "intentId": "edit-2", "kind": kind, "party": "eido", "origin": "task", "state": "pending",
                "payload": payload, "payloadHash": editHash(payload), "nonce": "n2", "documentIds": [String](),
                "editedFrom": "edit-1",
            ])
        case "confirm":
            guard body["value"] != nil || body["shown"] != nil else {
                return try reply(422, ["error": ["code": "invalid", "message": "No."]])
            }
            return try reply(200, ["ok": true, "confirmedAt": "2026-11-01T09:00:00.000Z", "extractionConfirmed": true])
        case "decision":
            let id = body["intentId"] as? String ?? ""
            let state = body["decision"] as? String ?? ""
            return try reply(200, ["intentId": id, "state": state])
        default:
            return try reply(200, ["intents": [String]()])
        }
    }

    private func reply(_ status: Int, _ object: [String: Any]) throws -> (status: Int, body: Data) {
        (status, try JSONSerialization.data(withJSONObject: object))
    }

    /// What was sent to paths that change something, in order: the path, and its body read again.
    var writes: [(path: String, body: JSONValue)] {
        transport.requests.filter { $0.httpMethod == "POST" }.map { request in
            let body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            return (request.url?.path ?? "", body ?? .null)
        }
    }
}

@MainActor
func editSession(
    _ transport: FakeTransport, signer: SoftwareSigner = SoftwareSigner(hasKey: true), refused: Counter = Counter()
) throws -> Session {
    let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
    return Session(
        origin: origin, transport: transport, signer: signer, isDemo: false, recognizer: FakeRecognizer(),
        synthesizer: FakeSynthesizer(), refused: { refused.increment(); return false })
}
