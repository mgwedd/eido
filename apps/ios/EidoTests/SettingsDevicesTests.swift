import Foundation
import Testing

@testable import Eido

@MainActor
struct SettingsDevicesTests {
    private static let phone = String(repeating: "a", count: 64)
    private static let other = String(repeating: "b", count: 64)
    private static let passkey = String(repeating: "c", count: 64)

    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: DevicesModel

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        model = DevicesModel(session: try settingsTestSession(gate.transport, signer: signer))
    }

    private static func key(_ id: String, _ kind: String, current: Bool = false, removed: Bool = false) -> DeviceKey {
        DeviceKey(
            fingerprint: id, createdAt: "2026-05-03T09:00:00Z", revokedAt: removed ? "2026-06-01T09:00:00Z" : nil,
            current: current, kind: kind)
    }

    @Test("the last passkey stays, and an app's key goes while any other key remains")
    func removable() {
        let phone = Self.key(Self.phone, "device", current: true), passkey = Self.key(Self.passkey, "passkey")
        let old = Self.key(Self.other, "passkey", removed: true)
        #expect(phone.canBeRemoved(among: [phone, passkey]))
        #expect(!phone.canBeRemoved(among: [phone, old]))
        #expect(!passkey.canBeRemoved(among: [phone, passkey, old]))
        #expect(passkey.canBeRemoved(among: [passkey, Self.key(Self.other, "passkey")]))
        #expect(!old.canBeRemoved(among: [phone, passkey, old]))
    }

    /// The gate's two routes, over the key it was asked to remove.
    private func revokes(_ fingerprint: String, answer: String) {
        let gate = gate
        gate.prepares("/api/gate/passkeys/revoke/prepare", .init(
            target: "credential", payload: #"{"action":"passkey.revoke","fingerprint":"\#(fingerprint)"}"#))
        gate.answers("POST /api/gate/passkeys/revoke") { body in
            body["fingerprint"] as? String == fingerprint && gate.accepts(body["approval"])
                ? (200, answer) : (403, SettingsTestGate.refusal)
        }
    }

    private static func list(removed: String) -> String {
        #"{"passkeys":[{"fingerprint":"\#(phone)","createdAt":"2026-05-03T09:00:00Z","revokedAt":null,"current":true,"kind":"device"},{"fingerprint":"\#(removed)","createdAt":"2026-05-03T09:00:00Z","revokedAt":"2026-06-01T09:00:00Z","current":false,"kind":"device"}]}"#
    }

    @Test("removing another device signs that key and shows the list the gate sent back")
    func removes() async throws {
        let t = try Self()
        t.revokes(Self.other, answer: Self.list(removed: Self.other))
        #expect(await t.model.remove(Self.key(Self.other, "device")))
        #expect(t.gate.accepted == ["credential"])
        #expect(t.model.loader.value?.last?.isRemoved == true)
    }

    @Test("a gate that prepares the removal of another key is not obeyed")
    func otherKey() async throws {
        let t = try Self()
        t.revokes(Self.phone, answer: Self.list(removed: Self.other))
        #expect(await !t.model.remove(Self.key(Self.other, "device")))
        #expect(t.signer.signCount == 0)
        #expect(t.model.failure == ControlProblem.different.message)
    }

    @Test("an answer in which the key is still there is not called removed")
    func stillThere() async throws {
        let t = try Self()
        t.revokes(Self.other, answer: Self.list(removed: Self.passkey))
        #expect(await !t.model.remove(Self.key(Self.other, "device")))
        #expect(t.model.failure == ControlProblem.unconfirmed.message)
    }

    private func makesCodes(expiresAt: String) {
        let gate = gate
        gate.prepares("/api/gate/admin/enrolment-codes/prepare", .init(
            target: "enrolment_code", payload: #"{"action":"enrolment_code.issue"}"#))
        gate.answers("POST /api/gate/admin/enrolment-codes") { body in
            gate.accepts(body["approval"])
                ? (201, #"{"code":"4F7K-9QX2-MB3D-H8RT","expiresAt":"\#(expiresAt)"}"#) : (403, SettingsTestGate.refusal)
        }
    }

    @Test("a code for a new device is signed for, and leaves memory when it is closed")
    func code() async throws {
        let t = try Self()
        t.makesCodes(expiresAt: "2099-01-01T00:00:00Z")
        await t.model.makeCode()
        #expect(t.model.code?.code == "4F7K-9QX2-MB3D-H8RT")
        #expect(t.gate.accepted == ["enrolment_code"])
        t.model.closeCode()
        #expect(t.model.code == nil)
    }

    @Test("a code that ran out leaves the screen and says so")
    func expired() async throws {
        let t = try Self()
        t.makesCodes(expiresAt: "2026-01-01T00:00:00Z")
        await t.model.makeCode()
        await t.model.expire(try #require(t.model.code))
        #expect(t.model.code == nil)
        #expect(t.model.said == "The code ran out unused. Make a new one.")
    }

    @Test("a Mac that can't send alerts is told apart from one that can", arguments: [
        (503, #"{"code":"unavailable","message":"native push is not configured"}"#, AlertSender.notSetUp),
        (400, #"{"code":"invalid_request","message":"No."}"#, .ready),
        (502, "bad gateway", .unknown), (401, #"{"code":"unauthenticated","message":"No."}"#, .unknown),
    ])
    func alerts(status: Int, body: String, sender: AlertSender) {
        #expect(AlertSender.of(status: status, body: Data(body.utf8)) == sender)
    }
}

struct AlertStandingTests {
    @Test("the settings offer only what can bring alerts", arguments: [
        (AlertPermission.notAsked, AlertSender.notSetUp, false, false), (.off, .notSetUp, false, false),
        (.notAsked, .ready, true, false), (.off, .ready, false, true), (.allowed, .ready, false, true),
        (.notAsked, .unknown, false, false), (.off, .unknown, false, true),
    ])
    func offers(permission: AlertPermission, sender: AlertSender, canAsk: Bool, opensSettings: Bool) {
        let standing = AlertStanding(permission: permission, sender: sender)
        #expect(standing.canAsk == canAsk)
        #expect(standing.opensSettings == opensSettings)
        #expect(standing.canArrive == (sender != .notSetUp))
    }

    @MainActor
    @Test("a decision counts once the owner is back in the chat")
    func backFromDeciding() throws {
        let session = try settingsTestSession(DemoServer(), signer: SoftwareSigner(hasKey: true))
        #expect(!session.isBackFromDeciding)
        session.chat.show(ThingRef(.waiting))
        session.decided()
        #expect(!session.isBackFromDeciding)
        session.chat.full = nil
        #expect(session.isBackFromDeciding)
    }
}

@MainActor
struct SettingsRecoveryTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: RecoveryModel

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        model = RecoveryModel(session: try settingsTestSession(gate.transport, signer: signer))
    }

    private static func iso(_ hours: Double) -> String { Date().addingTimeInterval(hours * 3600).formatted(.iso8601) }

    private func status(from start: Double) {
        gate.answers("GET /api/gate/passkey/status", 200, """
        {"enrolled":true,"revoked":false,"sessionExpiresAt":null,"recovery":{"startedAt":"\(Self.iso(start))",
        "maturesAt":"\(Self.iso(start + 24))","expiresAt":"\(Self.iso(start + 48))"}}
        """)
    }

    private func cancels(_ payload: String) {
        let gate = gate
        gate.prepares("/api/gate/passkey/recover/cancel/prepare", .init(target: "recovery_key", payload: payload))
        gate.answers("POST /api/gate/passkey/recover/cancel") { body in
            gate.accepts(body["approval"]) ? (200, #"{"recoveryKey":"NEW0-KEY0"}"#) : (403, SettingsTestGate.refusal)
        }
    }

    @Test("a recovery is shown while it can still be used, and not after")
    func window() async throws {
        let t = try Self()
        t.status(from: -2)
        await t.model.loader.refresh()
        #expect(t.model.loader.value?.window != nil)
        t.status(from: -49)
        await t.model.loader.refresh()
        #expect(t.model.loader.value == RecoveryModel.State(window: nil))
    }

    @Test("a recovery this app can't read is a failed read, never none")
    func unreadable() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/passkey/status", 200, #"{"enrolled":true,"revoked":false,"sessionExpiresAt":null,"recovery":{"startedAt":"x","maturesAt":"y","expiresAt":"z"}}"#)
        await t.model.loader.refresh()
        #expect(t.model.loader.value == nil)
        #expect(t.model.loader.problem == .failed)
    }

    @Test("stopping it is signed, and the new key is kept only until it is stored")
    func cancel() async throws {
        let t = try Self()
        t.cancels(#"{"action":"recovery.cancel","recoveryId":"r-1"}"#)
        await t.model.cancel()
        #expect(t.gate.accepted == ["recovery_key"])
        #expect(t.model.newKey == "NEW0-KEY0")
        t.model.keyStored()
        #expect(t.model.newKey == nil)
    }

    @Test("only the stop of a recovery is signed here", arguments: [
        #"{"action":"recovery.complete","recoveryId":"r-1"}"#, #"{"action":"recovery.cancel"}"#,
        #"{"action":"recovery.cancel","recoveryId":"r-1","also":"x"}"#,
    ])
    func otherPayload(payload: String) async throws {
        let t = try Self()
        t.cancels(payload)
        await t.model.cancel()
        #expect(t.signer.signCount == 0)
        #expect(t.model.newKey == nil)
        #expect(t.model.failure == ControlProblem.different.message)
    }

    @Test("the time left is rounded up, so it never says zero too early")
    func left() {
        let now = Date(timeIntervalSince1970: 0)
        #expect(RecoveryModel.left(until: now.addingTimeInterval(23 * 3600 + 40 * 60 + 1), now: now) == "23h 41m")
        #expect(RecoveryModel.left(until: now.addingTimeInterval(61), now: now) == "2m")
        #expect(RecoveryModel.left(until: now.addingTimeInterval(-5), now: now) == "0m")
    }
}
