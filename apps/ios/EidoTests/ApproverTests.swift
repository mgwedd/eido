import CryptoKit
import Foundation
import Testing

@testable import Eido

/// A gate that prepares one proposal and checks a decision the way the real one does: the session's
/// key, the envelope of ADR 0016, and the challenge over the stored hash, the id and the last nonce.
final class FakeApprovalGate: @unchecked Sendable {
    static let origin = "https://eido.example.invalid:8443"
    static let intent = "3f2c9a4e-5b1d-4c7a-9e8f-0a1b2c3d4e5f"
    static let mail = #"{"args":{"body":"See you Thursday.","subject":"Slides","to":["ada@example.com"]},"kind":"email.send"}"#

    private let lock = NSLock()
    private let spki: Data
    /// What the gate holds and will run.
    private var stored: String
    /// What it sends the phone. The same as `stored`, unless a test tampers with it.
    private var shown: String
    private var kind = "email.send"
    private var nonce = 0
    private var _approved = 0
    private var _rejections: [String?] = []
    private var _reachableForDecision = true
    /// What the gate says is enough, and what it holds a tap to.
    private var said: String?
    private var enough = "passkey"
    /// Why the next taps are refused, whatever they name.
    private var tapRefusal: String?
    private var _taps = 0

    init(signer: SoftwareSigner, stored: String = FakeApprovalGate.mail) throws {
        spki = try #require(WireFormat.spki(x963PublicKey: signer.publicKey()))
        self.stored = stored
        shown = stored
    }

    var taps: Int { lock.withLock { _taps } }
    /// `said` is what the phone is told. The gate itself goes by `enough`.
    func confirm(said: String?, enough: String) { lock.withLock { (self.said, self.enough) = (said, enough) } }

    func refuseTaps(_ reason: String) { lock.withLock { tapRefusal = reason } }

    var approved: Int { lock.withLock { _approved } }
    var rejections: [String?] { lock.withLock { _rejections } }

    func configure(shown: String? = nil, stored: String? = nil, kind: String? = nil, decisionArrives: Bool? = nil) {
        lock.withLock {
            if let shown { self.shown = shown }
            if let stored { self.stored = stored }
            if let kind { self.kind = kind }
            if let decisionArrives { _reachableForDecision = decisionArrives }
        }
    }

    lazy var transport = FakeTransport { [self] request in try lock.withLock { try handle(request) } }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        switch request.url?.path {
        case "/api/gate/approvals/\(Self.intent)/nonce":
            nonce += 1
            return json(200, prepared())
        case "/api/gate/approvals/\(Self.intent)/decision":
            guard _reachableForDecision else { throw URLError(.networkConnectionLost) }
            if body["decision"] as? String == "rejected" {
                _rejections.append(body["reasonCode"] as? String)
                return json(200, ["intentId": Self.intent, "state": "rejected"])
            }
            guard verifies(body) else { return json(403, ["error": ["code": "verification_failed", "message": "No."]]) }
            _approved += 1
            return json(200, ["intentId": Self.intent, "state": "approved", "execution": "executed"])
        case "/api/gate/intents/tap":
            _taps += 1
            let named = body["items"] as? [[String: String]]
            var reason = tapRefusal
            if reason == nil, named != [["intentId": Self.intent, "payloadHash": hash(stored)]] { reason = "changed" }
            if reason == nil, enough != "tap" { reason = "ineligible" }
            if let reason {
                return json(409, ["code": "batch_refused", "reason": reason, "intentId": Self.intent, "message": "No."])
            }
            _approved += 1
            let item = ["intentId": Self.intent, "execution": "executed"]
            return json(200, ["state": "approved", "nudge": false, "items": [item]])
        default:
            return (404, Data())
        }
    }

    private var currentNonce: String { independentBase64URLEncode(Data(repeating: UInt8(nonce), count: 32)) }

    private func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func prepared() -> [String: Any] {
        var fields: [String: Any] = [
            "intentId": Self.intent, "kind": kind, "party": "eido", "origin": "task", "state": "pending", "payload": shown,
            "payloadHash": hash(stored), "nonce": currentNonce, "documentIds": [String](),
        ]
        fields["confirm"] = said
        return fields
    }

    private func verifies(_ body: [String: Any]) -> Bool {
        guard body["nonce"] as? String == currentNonce, let assertion = body["assertion"] as? [String: String],
              let client = assertion["clientDataJSON"].flatMap(independentBase64URLDecode),
              let auth = assertion["authenticatorData"].flatMap(independentBase64URLDecode),
              let signature = assertion["signature"].flatMap(independentBase64URLDecode),
              let fields = try? JSONSerialization.jsonObject(with: client) as? [String: String],
              let key = try? P256.Signing.PublicKey(derRepresentation: spki),
              let der = try? P256.Signing.ECDSASignature(derRepresentation: signature)
        else { return false }
        let signed = #"["\#(hash(stored))","\#(Self.intent)","\#(currentNonce)"]"#
        return fields["type"] == "eido.device.get" && fields["origin"] == Self.origin
            && fields["challenge"] == independentBase64URLEncode(Data(SHA256.hash(data: Data(signed.utf8))))
            && auth == Data(SHA256.hash(data: Data("eido.example.invalid".utf8))) + Data([0x05, 0, 0, 0, 0])
            && assertion["credentialId"] == independentBase64URLEncode(Data(SHA256.hash(data: spki)))
            && key.isValidSignature(der, for: auth + Data(SHA256.hash(data: client)))
    }

    private func json(_ status: Int, _ object: [String: Any]) -> (status: Int, body: Data) {
        (status, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }
}

@MainActor
struct ApproverTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: FakeApprovalGate
    private let approver: Approver

    private init() throws {
        gate = try FakeApprovalGate(signer: signer)
        let origin = try #require(ServerOrigin(parsing: FakeApprovalGate.origin))
        approver = Approver(
            gate: GateClient(api: APIClient(origin: origin, transport: gate.transport)),
            signer: OwnerSigner(signer: signer, origin: origin))
    }

    private func prepare() async throws -> CheckedApproval { try await approver.prepare(FakeApprovalGate.intent) }

    private func problem(_ step: () async throws -> Void) async -> ApprovalProblem? {
        do {
            try await step()
            return nil
        } catch {
            return ApprovalProblem(error)
        }
    }

    @Test("approving signs the payload that was shown, and the gate accepts it")
    func approves() async throws {
        let t = try Self()
        let approval = try await t.prepare()
        #expect(approval.args["to"]?.strings == ["ada@example.com"])
        let result = try await t.approver.approve(approval, reason: "Send this email")
        #expect(result.execution == .executed)
        #expect(t.gate.approved == 1)
        #expect(t.signer.signCount == 1)
    }

    @Test("what the gate takes a tap for is approved without Face ID")
    func taps() async throws {
        let t = try Self()
        t.gate.confirm(said: "tap", enough: "tap")
        let approval = try await t.prepare()
        #expect(!approval.needsFace)
        #expect(try await t.approver.approve(approval, reason: "Archive").execution == .executed)
        #expect(t.gate.taps == 1)
        #expect(t.signer.signCount == 0)
    }

    @Test("a tap names what was shown, so one that changed since is not approved")
    func tapNamesPayload() async throws {
        let t = try Self()
        t.gate.confirm(said: "tap", enough: "tap")
        let approval = try await t.prepare()
        t.gate.configure(stored: FakeApprovalGate.mail.replacingOccurrences(of: "ada@", with: "eve@"))
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Archive") } == .changed)
        #expect(t.gate.approved == 0)
        #expect(t.gate.taps == 1)
    }

    @Test("a tap that is turned down says why", arguments: [
        ("not_pending", ApprovalProblem.notFound), ("changed", .changed), ("ineligible", .refused), ("a_new_word", .refused),
    ])
    func tapReasons(reason: String, problem: ApprovalProblem) async throws {
        let t = try Self()
        t.gate.confirm(said: "tap", enough: "tap")
        t.gate.refuseTaps(reason)
        let approval = try await t.prepare()
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Archive") } == problem)
        #expect(t.gate.approved == 0)
    }

    @Test("anything but a clear tap from the gate asks for Face ID", arguments: [nil, "passkey", "Tap", "nothing"])
    func signsUnlessTap(said: String?) async throws {
        let t = try Self()
        t.gate.confirm(said: said, enough: "tap")
        let approval = try await t.prepare()
        #expect(approval.needsFace)
        _ = try await t.approver.approve(approval, reason: "Send")
        #expect(t.gate.taps == 0)
        #expect(t.signer.signCount == 1)
    }

    @Test("a tap for something that needs a signature approves nothing")
    func tapRefused() async throws {
        let t = try Self()
        t.gate.confirm(said: "tap", enough: "passkey")
        let approval = try await t.prepare()
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Send") } == .refused)
        #expect(t.gate.approved == 0)
    }

    @Test("a payload that is not the one its hash names is never shown or signed")
    func tampered() async throws {
        let t = try Self()
        t.gate.configure(shown: FakeApprovalGate.mail.replacingOccurrences(of: "ada@", with: "eve@"))
        #expect(await t.problem { _ = try await t.prepare() } == .changed)
        #expect(t.signer.signCount == 0)
    }

    @Test("a payload that two readers could read differently can't be approved")
    func repeatedKey() async throws {
        let t = try Self()
        let twice = #"{"args":{"body":"a","to":["ada@example.com"],"to":["eve@example.com"]},"kind":"email.send"}"#
        t.gate.configure(shown: twice, stored: twice)
        #expect(await t.problem { _ = try await t.prepare() } == .unreadable)
    }

    @Test("a payload of another kind than the gate named can't be approved")
    func wrongKind() async throws {
        let t = try Self()
        t.gate.configure(kind: "email.archive")
        #expect(await t.problem { _ = try await t.prepare() } == .unreadable)
    }

    @Test("a payload that changed in the gate after it was shown is refused there")
    func changedAfterShown() async throws {
        let t = try Self()
        let approval = try await t.prepare()
        t.gate.configure(stored: FakeApprovalGate.mail.replacingOccurrences(of: "ada@", with: "eve@"))
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Send") } == .refused)
        #expect(t.gate.approved == 0)
    }

    @Test("only the latest preparation can be approved")
    func oldNonce() async throws {
        let t = try Self()
        let first = try await t.prepare()
        _ = try await t.prepare()
        #expect(await t.problem { _ = try await t.approver.approve(first, reason: "Send") } == .refused)
        #expect(t.gate.approved == 0)
    }

    @Test("no Face ID match sends nothing", arguments: [
        (DeviceKeyError.cancelled, ApprovalProblem.cancelled), (.biometryFailed, .faceNotMatched),
        (.keyMissing, .keyMissing),
    ])
    func faceID(failure: DeviceKeyError, expected: ApprovalProblem) async throws {
        let t = try Self()
        let approval = try await t.prepare()
        t.signer.failNextSign(with: failure)
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Send") } == expected)
        #expect(t.gate.transport.requests.count == 1)
    }

    @Test("a decision that got no answer reads as unknown, not as refused")
    func noAnswer() async throws {
        let t = try Self()
        let approval = try await t.prepare()
        t.gate.configure(decisionArrives: false)
        #expect(await t.problem { _ = try await t.approver.approve(approval, reason: "Send") } == .unconfirmed)
    }

    @Test("turning something down needs no signature and carries the reason")
    func rejects() async throws {
        let t = try Self()
        try await t.approver.reject(FakeApprovalGate.intent, reason: .wrongTime)
        try await t.approver.reject(FakeApprovalGate.intent, reason: nil)
        #expect(t.gate.rejections == ["wrong_time", nil])
        #expect(t.signer.signCount == 0)
    }
}
