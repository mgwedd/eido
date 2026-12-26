import Foundation

private struct ApnsRegistration: Encodable { let token: String }
private struct ApnsRegistered: Decodable { let id: String }
/// The removal names no token: the gate removes the session's own device's tokens and nothing else.
private struct ApnsRemoval: Encodable {}
private struct ApnsRemoved: Decodable { let removed: Int }

/// The gate routes push uses. All need the device's session cookie, which `URLSession` sends.
extension GateClient {
    /// Stores this device's APNs token. The gate keeps one live token per device, so sending a
    /// new token replaces the old one, and it answers only the token's row id.
    func registerApns(token: String) async throws {
        let _: ApnsRegistered = try await api.post(
            "/api/gate/push/apns", body: ApnsRegistration(token: token))
    }

    /// Asks the gate to stop sending to this device, as it signs out. `cookies` are of the session that
    /// has left this iPhone by then, so the request carries them itself.
    func removeApns(carrying cookies: [String: String]) async throws {
        let _: ApnsRemoved = try await api.post(
            "/api/gate/push/apns/remove", body: ApnsRemoval(), carrying: cookies, timeout: 5)
    }
}
