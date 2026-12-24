import Foundation
import Testing

@testable import Eido

/// The one way a settings change is signed: what the gate prepared must be what was asked for.
@MainActor
struct SettingsControlApprovalTests {
    private struct Answer: Decodable, Sendable { let done: Bool }

    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let control: ControlApproval
    private static let change = SettingsTestGate.Change(
        target: "connector_enable:things", payload: #"{"action":"connector.enable","connector":"things"}"#)

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        let origin = try #require(ServerOrigin(parsing: SettingsTestGate.origin))
        control = ControlApproval(
            api: APIClient(origin: origin, transport: gate.transport), signer: OwnerSigner(signer: signer, origin: origin))
        let held = gate
        held.prepares("/api/gate/x/prepare", Self.change)
        held.answers("POST /api/gate/x") { body in
            held.accepts(body["approval"]) ? (200, #"{"done":true}"#) : (403, SettingsTestGate.refusal)
        }
    }

    private static let expected = ExpectedControl(
        target: "connector_enable:things", payload: ["action": "connector.enable", "connector": "things"])

    /// Prepares and signs. Returns why it stopped, or nil when the gate took the change.
    private func change(expected: ExpectedControl? = nil) async -> ControlProblem? {
        do {
            let checked = try await control.prepare("/api/gate/x/prepare", expected: expected ?? Self.expected)
            let answer: Answer = try await control.submit(
                checked, to: "/api/gate/x", reason: "Connect Things", body: { SignedControlBody(approval: $0) })
            return answer.done ? nil : .refused("not done")
        } catch {
            return ControlProblem(error)
        }
    }

    @Test("the change that was asked for is signed so that the gate accepts it")
    func signs() async throws {
        let t = try Self()
        #expect(await t.change() == nil)
        #expect(t.gate.accepted == ["connector_enable:things"])
        #expect(t.signer.signCount == 1)
    }

    @Test("anything else than what was asked for never reaches Face ID", arguments: [
        "another payload", "one more field", "a repeated field", "a payload its hash does not name", "another target",
        "another purpose", "another challenge",
    ])
    func different(_ tampering: String) async throws {
        let t = try Self()
        var change = Self.change
        switch tampering {
        case "another payload": change.payload = #"{"action":"connector.enable","connector":"messages"}"#
        case "one more field": change.payload = #"{"action":"connector.enable","connector":"things","scope":"all"}"#
        case "a repeated field":
            change.payload = #"{"action":"connector.enable","connector":"messages","connector":"things"}"#
        case "a payload its hash does not name": change.shownHash = String(repeating: "a", count: 64)
        case "another target": change.target = "connector_enable:messages"
        case "another purpose": change.purpose = "manifest.pin"
        default: change.shownChallenge = String(repeating: "A", count: 43)
        }
        t.gate.prepares("/api/gate/x/prepare", change)
        #expect(await t.change() == .different)
        #expect(t.signer.signCount == 0)
        #expect(t.gate.asked == ["POST /api/gate/x/prepare"])
    }

    @Test("a change the screen named by its hash is signed only with that hash")
    func namedHash() async throws {
        let t = try Self()
        let other = ExpectedControl(
            target: "connector_enable:things", payloadHash: String(repeating: "b", count: 64), allows: { _ in true })
        #expect(await t.change(expected: other) == .different)
        #expect(t.signer.signCount == 0)
        // printf '{"action":"connector.enable","connector":"things"}' | shasum -a 256
        let same = ExpectedControl(
            target: "connector_enable:things",
            payloadHash: "7a9fa13ea48d3897620ae87e572fcde5a5a82916e7507a6a53be55594d515b33", allows: { _ in true })
        #expect(await t.change(expected: same) == nil)
    }

    @Test("without a Face ID match nothing is sent", arguments: [
        (DeviceKeyError.cancelled, ControlProblem.cancelled), (.biometryFailed, .faceNotMatched), (.keyMissing, .keyMissing),
    ])
    func noFace(failure: DeviceKeyError, problem: ControlProblem) async throws {
        let t = try Self()
        t.signer.failNextSign(with: failure)
        #expect(await t.change() == problem)
        #expect(t.gate.asked == ["POST /api/gate/x/prepare"])
    }

    @Test("a signed change without a clear answer reads as unknown, never as failed", arguments: [
        "no answer", "a proxy's 502", "the gate's own 503", "an unreadable answer",
    ])
    func unconfirmed(_ answer: String) async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/x") { _ in
            switch answer {
            case "no answer": throw URLError(.networkConnectionLost)
            case "a proxy's 502": return (502, "bad gateway")
            case "the gate's own 503": return (503, #"{"error":{"code":"unavailable","message":"No."}}"#)
            default: return (200, "{}")
            }
        }
        #expect(await t.change() == .unconfirmed)
        #expect(t.gate.asked.count == 2)
    }

    @Test("the gate's refusals keep apart the session, the signature and the rest", arguments: [
        (401, #"{"error":{"code":"unauthenticated","message":"No."}}"#, ControlProblem.sessionEnded),
        (403, SettingsTestGate.refusal, .signatureRefused),
        (409, #"{"error":{"code":"unavailable","message":"No."}}"#, .refused("unavailable")),
    ])
    func refusals(status: Int, body: String, problem: ControlProblem) async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/x", status, body)
        #expect(await t.change() == problem)
    }

    @Test("a gate that can't be reached to prepare a change left everything as it was")
    func offline() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/y") { _ in throw URLError(.timedOut) }
        do {
            _ = try await t.control.prepare("/api/gate/y", expected: Self.expected)
            Issue.record("prepared without an answer")
        } catch {
            #expect(ControlProblem(error) == .offline)
        }
    }
}
