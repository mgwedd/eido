import Foundation
import Testing

@testable import Eido

@MainActor
struct GateActsTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let acts: GateActs
    private let ended = Counter()

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        let ended = ended
        acts = GateActs(try settingsTestSession(gate.transport, signer: signer, refused: { ended.increment(); return true }))
    }

    private static let setting = [GateActs.Setting(key: "EIDO_UPDATE_CHECK", value: "1")]
    private static let stepUpRequired = #"{"code":"step_up_required","message":"confirm with your passkey"}"#

    /// A gate that takes settings and repairs only after a step-up, as the real one does.
    private func wantsFace() {
        let gate = gate, confirmed = Counter(), required = Self.stepUpRequired
        gate.answers("POST /api/gate/setup/settings") { body in
            guard confirmed.value > 0 else { return (403, required) }
            let set = body["set"] as? [[String: String]]
            return (set == [["key": "EIDO_UPDATE_CHECK", "value": "1"]] ? 202 : 400, "{}")
        }
        gate.answers("POST /api/gate/setup/repairs") { body in
            guard confirmed.value > 0 else { return (403, required) }
            return (body as? [String: String] == ["repair": "start-core"] ? 202 : 400, "{}")
        }
        gate.answers("POST /api/gate/auth/step-up/options",
                     #"{"challenge":"abc","rpId":"eido.example.invalid","expiresAt":"2026-05-01T10:00:00.000Z"}"#)
        gate.answers("POST /api/gate/auth/step-up") { body in
            guard let assertion = body["assertion"] as? [String: String],
                  let client = assertion["clientDataJSON"].flatMap(independentBase64URLDecode),
                  let fields = try JSONSerialization.jsonObject(with: client) as? [String: String],
                  fields["type"] == "eido.device.login", fields["challenge"] == "abc"
            else { return (403, SettingsTestGate.refusal) }
            confirmed.increment()
            return (200, #"{"expiresAt":"2026-05-01T10:05:00.000Z"}"#)
        }
    }

    @Test("a setting asks for Face ID when the gate wants it, signed as a sign-in, and is then sent again")
    func stepsUp() async throws {
        let t = try Self()
        t.wantsFace()
        #expect(await t.acts.save(Self.setting, reason: "Turn on") == .taken)
        #expect(t.gate.asked == [
            "POST /api/gate/setup/settings", "POST /api/gate/auth/step-up/options", "POST /api/gate/auth/step-up",
            "POST /api/gate/setup/settings",
        ])
        #expect(await t.acts.save(Self.setting, reason: "Turn on") == .taken)
        #expect(t.signer.signCount == 1, "the match counts for a while")
    }

    @Test("without a Face ID match the setting is not sent again")
    func noFace() async throws {
        let t = try Self()
        t.wantsFace()
        t.signer.failNextSign(with: .cancelled)
        #expect(await t.acts.save(Self.setting, reason: "Turn on") == .stopped("Nothing was changed."))
        #expect(t.gate.asked.filter { $0.hasSuffix("/settings") }.count == 1)
    }

    @Test("a repair asks for Face ID when the gate wants it, and is then sent again")
    func repair() async throws {
        let t = try Self()
        t.wantsFace()
        #expect(await t.acts.repair("start-core", reason: "Start it again") == .taken)
        #expect(t.gate.asked == [
            "POST /api/gate/setup/repairs", "POST /api/gate/auth/step-up/options", "POST /api/gate/auth/step-up",
            "POST /api/gate/setup/repairs",
        ])
        #expect(t.signer.signCount == 1)
    }

    @Test("a step written down never asks for Face ID, whatever the gate answers")
    func record() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/setup/records", 403, Self.stepUpRequired)
        let page = try SetupAnswers.decoded(SetupAnswers.page(
            features: [SetupAnswers.feature("mac", "off", [SetupAnswers.step("a")])]))
        let step = try #require(page.step("mac/a"))
        #expect(await t.acts.record(step, .done) == .refused("confirm with your passkey"))
        #expect(t.signer.signCount == 0)
    }

    @Test("what came of it is told apart: turned down, in words, or not known", arguments: [
        (400, #"{"code":"invalid_request","message":"not that"}"#, ActAnswer.refused("not that")),
        (503, #"{"code":"busy","message":"another stack job is running"}"#, .refused("another stack job is running")),
        (501, #"{"code":"unsupported_platform","message":"not here"}"#, .refused("not here")),
        (503, #"{"code":"supervisor_unavailable","message":"it is not answering"}"#, .unclear),
        (502, "bad gateway", .unclear), (202, "", .taken),
    ])
    func answers(status: Int, body: String, answer: ActAnswer) async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/setup/repairs", status, body)
        #expect(await t.acts.repair("start-core", reason: "Start it again") == answer)
    }

    @Test("no answer means that it is not known, and it is not sent again")
    func noAnswer() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/admin/stack/stop") { _ in throw URLError(.networkConnectionLost) }
        #expect(await t.acts.ask(.stop, of: "core", reason: "Stop it") == .unclear)
        #expect(t.gate.asked == ["POST /api/gate/admin/stack/stop"])
    }

    @Test("a session that ended is checked, and nothing is said to have happened")
    func signedOut() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/setup/repairs", 401, #"{"code":"unauthenticated","message":"No."}"#)
        #expect(await t.acts.repair("start-core", reason: "Start it again") == .stopped("You were signed out. Nothing was changed."))
        #expect(t.ended.value == 1)
    }
}
