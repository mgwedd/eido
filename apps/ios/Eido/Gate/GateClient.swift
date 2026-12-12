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
        try await api.post("/api/gate/auth/login/options", body: EmptyBody())
    }

    func login(assertion: DeviceAssertion) async throws -> GateSession {
        try await api.post("/api/gate/auth/login", body: LoginBody(assertion: assertion))
    }

    private struct CodeBody: Encodable { let code: String }
    private struct EnrolBody: Encodable {
        let code: String
        let registration: DeviceRegistration
    }
    private struct LoginBody: Encodable { let assertion: DeviceAssertion }
    private struct EmptyBody: Encodable {}
}
