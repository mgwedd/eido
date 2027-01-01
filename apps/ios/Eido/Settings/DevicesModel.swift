import Foundation
import Observation

/// One key that can approve in eido, as the gate lists it (`GatePasskey`).
struct DeviceKey: Decodable, Equatable, Identifiable, Sendable {
    /// SHA-256 of the credential id, in hex.
    let fingerprint: String
    let createdAt: String
    let revokedAt: String?
    /// True for the key that opened this session: this iPhone's own.
    let current: Bool
    let kind: String?

    var id: String { fingerprint }
    var isRemoved: Bool { revokedAt != nil }
    var isApp: Bool { kind == "device" }

    /// Enough of the fingerprint to tell two keys apart.
    var short: String { String(fingerprint.prefix(8)) }

    var title: String {
        if current { return "This iPhone" }
        return isApp ? "An iPhone with the eido app" : "Passkey"
    }

    /// "Added May 3, 2026, key 1a2b3c4d".
    var detail: String {
        let date = { (stamp: String) in ISODate.parse(stamp)?.formatted(date: .abbreviated, time: .omitted) ?? "" }
        let added = "Added \(date(createdAt)), key \(short)"
        guard let revokedAt else { return added }
        return "\(added), removed \(date(revokedAt))"
    }

    /// Whether the gate lets a phone remove this key. It keeps the last passkey, the only way into
    /// eido in a browser, for the Mac to remove; an app's key goes while any other key remains.
    func canBeRemoved(among keys: [DeviceKey]) -> Bool {
        guard !isRemoved else { return false }
        let others = keys.filter { $0.fingerprint != fingerprint && !$0.isRemoved }
        return isApp ? !others.isEmpty : others.contains { !$0.isApp }
    }
}

/// `GatePasskeyList`.
struct DeviceKeyList: Decodable, Equatable, Sendable { let passkeys: [DeviceKey] }

/// A single-use code for a new device (`GateEnrolmentCode`). Held in memory until it is used up.
struct EnrolmentCode: Decodable, Equatable, Sendable {
    let code: String
    let expiresAt: String
}

/// The passkeys and devices card: which keys there are, removing one, and a code for a new device.
@MainActor
@Observable
final class DevicesModel {
    enum Work: Equatable { case removing(DeviceKey.ID), makingCode }

    let loader: Loader<[DeviceKey]>
    private(set) var work: Work?
    private(set) var failure: String?
    private(set) var said: String?
    /// Shown once. Closing it, or its last minute passing, drops it.
    private(set) var code: EnrolmentCode?

    private let session: Session

    init(session: Session) {
        self.session = session
        let gate = session.gate
        loader = session.loader {
            let list: DeviceKeyList = try await gate.api.get("/api/gate/passkeys")
            return list.passkeys
        }
    }

    /// Removes a key with Face ID. True once the gate said so.
    func remove(_ key: DeviceKey) async -> Bool {
        struct Target: Encodable, Sendable { let fingerprint: String }
        struct Body: Encodable, Sendable {
            let fingerprint: String
            let approval: ControlSignature
        }
        let fingerprint = key.fingerprint
        let list: DeviceKeyList? = await run(.removing(key.id)) { control -> DeviceKeyList in
            let checked = try await control.prepare(
                "/api/gate/passkeys/revoke/prepare", body: Target(fingerprint: fingerprint),
                expected: ExpectedControl(
                    target: "credential", payload: ["action": "passkey.revoke", "fingerprint": .string(fingerprint)]))
            let after: DeviceKeyList = try await control.submit(
                checked, to: "/api/gate/passkeys/revoke",
                reason: key.current ? "Remove this iPhone from eido" : "Remove this device from eido",
                body: { Body(fingerprint: fingerprint, approval: $0) })
            // The answer is the list as it is now: this key must be off it.
            guard after.passkeys.contains(where: { $0.fingerprint == fingerprint && $0.isRemoved }) else {
                throw ControlProblem.unconfirmed
            }
            return after
        }
        guard let list else { return false }
        // Removing this iPhone's own key ended the session, so there is nothing left to read with.
        if !key.current {
            loader.set(list.passkeys)
            said = "Removed. It can no longer open eido or approve anything."
            session.changed()
        }
        return true
    }

    /// Makes a code with Face ID. An earlier unused one stops working.
    func makeCode() async {
        let made: EnrolmentCode? = await run(.makingCode) { control -> EnrolmentCode in
            let checked = try await control.prepare(
                "/api/gate/admin/enrolment-codes/prepare",
                expected: ExpectedControl(target: "enrolment_code", payload: ["action": "enrolment_code.issue"]))
            return try await control.submit(
                checked, to: "/api/gate/admin/enrolment-codes", reason: "Make a code for a new device",
                body: { SignedControlBody(approval: $0) })
        }
        code = made
    }

    func closeCode() { code = nil }

    /// Drops the code when it stops working, and says so. Waits for that while the code is shown.
    func expire(_ shown: EnrolmentCode, now: Date = Date()) async {
        let left = ISODate.parse(shown.expiresAt)?.timeIntervalSince(now) ?? 0
        if left > 0 { try? await Task.sleep(for: .seconds(left)) }
        guard !Task.isCancelled, code == shown else { return }
        code = nil
        said = "The code ran out unused. Make a new one."
    }

    private func run<Value>(_ kind: Work, _ change: @MainActor (ControlApproval) async throws -> Value) async -> Value? {
        guard work == nil else { return nil }
        work = kind
        failure = nil
        said = nil
        defer { work = nil }
        do {
            return try await change(ControlApproval(session))
        } catch {
            let problem = ControlProblem(error)
            failure = problem == .refused("forbidden") ? "The last passkey can only be removed on your Mac." : problem.message
            await session.check(after: problem)
            if problem == .unconfirmed || problem == .refused("already_decided") { await loader.refresh() }
            return nil
        }
    }
}
