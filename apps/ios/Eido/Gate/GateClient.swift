import Foundation

struct GateChallenge: Decodable, Equatable, Sendable {
    let challenge: String
    let rpId: String
    let expiresAt: String
}

struct GateEnrolled: Decodable, Equatable, Sendable {
    let expiresAt: String
    /// Present only when this enrolment is the gate's first credential. Shown once.
    let recoveryKey: String?
}

struct GateSession: Decodable, Equatable, Sendable {
    let expiresAt: String
}

struct CredentialStatus: Decodable, Equatable, Sendable {
    let enrolled: Bool
    let revoked: Bool
    let sessionExpiresAt: String?
    /// Present while a recovery is pending (`GateRecoveryWindow`).
    let recovery: RecoveryWindowBody?

    /// When this iPhone's session ends. Nil when none is running.
    func sessionEnds(after now: Date) -> Date? {
        guard let ends = sessionExpiresAt.flatMap(ISODate.parse), ends > now else { return nil }
        return ends
    }
}

/// A pending recovery as the gate sends it: it matures 24 hours after it starts and lapses 24
/// hours after that.
struct RecoveryWindowBody: Decodable, Equatable, Sendable {
    let startedAt: String
    let maturesAt: String
    let expiresAt: String
}

struct GateRecoveryCompleted: Decodable, Equatable, Sendable {
    let expiresAt: String
    /// The replacement recovery key. The one used is consumed. Shown once.
    let recoveryKey: String
}

struct DeviceRegistration: Encodable, Equatable, Sendable {
    let credentialId: String
    let clientDataJSON: String
    let authenticatorData: String
    let publicKey: String
    let signature: String
}

struct DeviceAssertion: Encodable, Equatable, Sendable {
    let credentialId: String
    let authenticatorData: String
    let clientDataJSON: String
    let signature: String
}

/// The phone listener's routes (`/api/gate/...`) the native app uses.
struct GateClient: Sendable {
    let api: APIClient

    func status() async throws -> CredentialStatus {
        try await api.get("/api/gate/passkey/status")
    }

    func enrolOptions(code: String) async throws -> GateChallenge {
        try await api.post("/api/gate/passkey/enroll/options", body: CodeBody(code: code))
    }

    func enrol(code: String, registration: DeviceRegistration) async throws -> GateEnrolled {
        try await api.post(
            "/api/gate/device/enroll", body: EnrolBody(code: code, registration: registration))
    }

    func loginOptions() async throws -> GateChallenge {
        try await api.post("/api/gate/auth/login/options", body: NoFields())
    }

    func login(assertion: DeviceAssertion) async throws -> GateSession {
        try await api.post("/api/gate/auth/login", body: LoginBody(assertion: assertion))
    }

    /// Ends the session that `cookies` opened. They have left this iPhone by then, so the request
    /// carries them itself.
    func logOut(carrying cookies: [String: String]) async throws {
        let _: LoggedOut = try await api.post(
            "/api/gate/auth/logout", body: NoFields(), carrying: cookies, timeout: 5)
    }

    /// Starts the recovery delay. The gate answers one generic 403 for any refusal.
    func recoverStart(recoveryKey: String) async throws -> RecoveryWindowBody {
        try await api.post("/api/gate/passkey/recover/start", body: RecoveryKeyBody(recoveryKey: recoveryKey))
    }

    /// A registration challenge, given only once the recovery has matured and before it lapses.
    func recoverOptions(recoveryKey: String) async throws -> GateChallenge {
        try await api.post("/api/gate/passkey/recover/options", body: RecoveryKeyBody(recoveryKey: recoveryKey))
    }

    /// Completes the recovery with a new device key, in one gate transaction with the session.
    func recoverComplete(
        recoveryKey: String, registration: DeviceRegistration
    ) async throws -> GateRecoveryCompleted {
        try await api.post(
            "/api/gate/passkey/recover/complete",
            body: RecoverCompleteBody(recoveryKey: recoveryKey, deviceRegistration: registration))
    }

    private struct CodeBody: Encodable { let code: String }
    private struct RecoveryKeyBody: Encodable { let recoveryKey: String }
    private struct RecoverCompleteBody: Encodable {
        let recoveryKey: String
        let deviceRegistration: DeviceRegistration
    }
    private struct EnrolBody: Encodable {
        let code: String
        let registration: DeviceRegistration
    }
    private struct LoginBody: Encodable { let assertion: DeviceAssertion }
    private struct LoggedOut: Decodable {}
}
