import Foundation

/// An approval waiting in the gate, as `GET /api/gate/approvals` lists it. Only the id is read:
/// the card itself, and the signing, are in the web app.
struct PendingApproval: Decodable, Equatable, Sendable {
    let id: String
}

private struct PendingApprovalList: Decodable { let intents: [PendingApproval] }
private struct ApnsRegistration: Encodable { let token: String }
private struct ApnsRegistered: Decodable { let id: String }

/// The gate routes push uses. Both need the device's session cookie, which `URLSession` sends.
extension GateClient {
    /// Stores this device's APNs token. The gate keeps one live token per device, so sending a
    /// new token replaces the old one, and it answers only the token's row id.
    func registerApns(token: String) async throws {
        let _: ApnsRegistered = try await api.post(
            "/api/gate/push/apns", body: ApnsRegistration(token: token))
    }

    func pendingApprovals() async throws -> [PendingApproval] {
        let list: PendingApprovalList = try await api.get("/api/gate/approvals")
        return list.intents
    }
}
