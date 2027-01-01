import CryptoKit
import Foundation
import Testing

@testable import Eido

/// A gate that prepares settings changes and checks a signed one the way the real one does: the
/// session's key, the envelope of ADR 0016, and the challenge over the purpose, target, id, hash and
/// nonce it holds. Everything it hashes and signs is computed here, not with the app's own code.
final class SettingsTestGate: @unchecked Sendable {
    static let origin = "https://eido.example.invalid:8443"

    struct Change: Sendable {
        var purpose = "policy.set"
        var target: String
        var payload: String
        /// What the phone is sent instead, when a test tampers with it.
        var shownPayload: String?
        var shownTarget: String?
        var shownPurpose: String?
        var shownHash: String?
        var shownChallenge: String?
    }

    typealias Route = @Sendable ([String: Any]) throws -> (status: Int, body: String)

    private let lock = NSLock()
    private let spki: Data
    private var changes: [String: Change] = [:]
    private var routes: [String: Route] = [:]
    private var prepared: [String: (change: Change, nonce: String)] = [:]
    private var counter = 0
    private var _accepted: [String] = []

    init(signer: SoftwareSigner) throws {
        spki = try #require(WireFormat.spki(x963PublicKey: signer.publicKey()))
    }

    /// The targets of the changes whose signature held.
    var accepted: [String] { lock.withLock { _accepted } }

    /// `POST path` prepares `change`.
    func prepares(_ path: String, _ change: Change) { lock.withLock { changes[path] = change } }

    /// `method path` answers with what `route` says, given the request's body.
    func answers(_ methodAndPath: String, _ route: @escaping Route) { lock.withLock { routes[methodAndPath] = route } }

    func answers(_ methodAndPath: String, _ status: Int, _ body: String) {
        answers(methodAndPath) { _ in (status, body) }
    }

    func answers(_ methodAndPath: String, _ body: String) { answers(methodAndPath, 200, body) }

    lazy var transport = FakeTransport { [self] request in try handle(request) }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        let path = request.url?.path ?? ""
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let (change, route) = lock.withLock { (changes[path], routes["\(request.httpMethod ?? "") \(path)"]) }
        if let change { return (200, prepare(change)) }
        guard let route else { return (404, Data(#"{"error":{"code":"not_found","message":"No."}}"#.utf8)) }
        let answer = try route(body)
        return (answer.status, Data(answer.body.utf8))
    }

    private static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func challenge(_ change: Change, id: String, nonce: String) -> String {
        let text = #"["eido.control.v1","\#(change.purpose)","\#(change.target)","\#(id)","\#(hash(change.payload))","\#(nonce)"]"#
        return independentBase64URLEncode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    private func prepare(_ change: Change) -> Data {
        lock.withLock {
            counter += 1
            let id = "change-\(counter)", nonce = independentBase64URLEncode(Data(repeating: UInt8(counter), count: 32))
            prepared[id] = (change, nonce)
            let sent: [String: String] = [
                "id": id, "purpose": change.shownPurpose ?? change.purpose, "target": change.shownTarget ?? change.target,
                "payload": change.shownPayload ?? change.payload,
                "payloadHash": change.shownHash ?? Self.hash(change.shownPayload ?? change.payload), "nonce": nonce,
                "challenge": change.shownChallenge ?? Self.challenge(change, id: id, nonce: nonce),
            ]
            return (try? JSONSerialization.data(withJSONObject: sent)) ?? Data()
        }
    }

    /// `change` prepared, as text, for a route that wraps it in an answer of its own.
    func approval(_ change: Change) -> String { String(decoding: prepare(change), as: UTF8.self) }

    /// Whether `approval` is signed over the change the gate holds for it. Each works once.
    func accepts(_ approval: Any?) -> Bool {
        guard let approval = approval as? [String: Any], let id = approval["id"] as? String,
              let assertion = approval["assertion"] as? [String: String],
              let held = lock.withLock({ prepared.removeValue(forKey: id) }), approval["nonce"] as? String == held.nonce,
              let client = assertion["clientDataJSON"].flatMap(independentBase64URLDecode),
              let auth = assertion["authenticatorData"].flatMap(independentBase64URLDecode),
              let signature = assertion["signature"].flatMap(independentBase64URLDecode),
              let fields = try? JSONSerialization.jsonObject(with: client) as? [String: String],
              let key = try? P256.Signing.PublicKey(derRepresentation: spki),
              let der = try? P256.Signing.ECDSASignature(derRepresentation: signature),
              fields["type"] == "eido.device.get", fields["origin"] == Self.origin,
              fields["challenge"] == Self.challenge(held.change, id: id, nonce: held.nonce),
              assertion["credentialId"] == independentBase64URLEncode(Data(SHA256.hash(data: spki))),
              key.isValidSignature(der, for: auth + Data(SHA256.hash(data: client)))
        else { return false }
        lock.withLock { _accepted.append(held.change.target) }
        return true
    }

    /// The paths that were asked for, in order.
    var asked: [String] { transport.requests.map { "\($0.httpMethod ?? "") \($0.url?.path ?? "")" } }

    static let refusal = #"{"error":{"code":"verification_failed","message":"No."}}"#
}

/// An open session on a fake transport, for the settings cards' models.
@MainActor
func settingsTestSession(
    _ transport: any HTTPTransport, signer: any DeviceSigner, isDemo: Bool = false,
    refused: @escaping @MainActor () async -> Bool = { true }
) throws -> Session {
    let origin = try #require(ServerOrigin(parsing: SettingsTestGate.origin))
    return Session(
        origin: origin, transport: transport, signer: signer, isDemo: isDemo, recognizer: FakeRecognizer(),
        synthesizer: FakeSynthesizer(), refused: refused)
}
