import Foundation
import Testing

@testable import Eido

/// A stand-in for the system: records what the coordinator asked of it.
@MainActor
final class FakePushSystem: PushSystem {
    var allowAlerts = true
    private(set) var authorizationRequests = 0
    private(set) var registrations = 0
    private(set) var unregistrations = 0
    private(set) var clears = 0
    private(set) var opened: [URL] = []

    func requestAuthorization() async -> Bool {
        authorizationRequests += 1
        return allowAlerts
    }
    func registerForRemoteNotifications() { registrations += 1 }
    func unregisterForRemoteNotifications() { unregistrations += 1 }
    func clearDeliveredNotifications() { clears += 1 }
    func open(_ url: URL) { opened.append(url) }
}

/// A gate that answers the two routes push uses, and checks the bodies the way the gate does:
/// `POST /push/apns` takes exactly `{token}` with 32 to 100 bytes of hex.
final class FakePushGate: @unchecked Sendable {
    private let lock = NSLock()
    private var _pending: [String] = []
    private var _apnsStatus = 200
    private var _approvalsStatus = 200
    private var _reachable = true
    private var _tokens: [String] = []

    func configure(pending: [String]? = nil, apnsStatus: Int? = nil, approvalsStatus: Int? = nil, reachable: Bool? = nil) {
        lock.withLock {
            if let pending { _pending = pending }
            if let apnsStatus { _apnsStatus = apnsStatus }
            if let approvalsStatus { _approvalsStatus = approvalsStatus }
            if let reachable { _reachable = reachable }
        }
    }

    var tokens: [String] { lock.withLock { _tokens } }

    /// How many times the app asked for the waiting approvals.
    var approvalReads: Int { transport.requests.filter { $0.url?.path == "/api/gate/approvals" }.count }

    lazy var transport = FakeTransport { [self] request in try handle(request) }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        guard lock.withLock({ _reachable }) else { throw URLError(.notConnectedToInternet) }
        switch (request.httpMethod ?? "", request.url?.path ?? "") {
        case ("GET", "/api/gate/approvals"):
            let (status, pending) = lock.withLock { (_approvalsStatus, _pending) }
            guard status == 200 else { return (status, Data()) }
            let intents = pending.map { ["id": $0, "kind": "mail.send", "state": "pending", "tier": "approval"] }
            return (200, (try? JSONSerialization.data(withJSONObject: ["intents": intents])) ?? Data())
        case ("POST", "/api/gate/push/apns"):
            let status = lock.withLock { _apnsStatus }
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
            guard status == 200 || status == 201, request.value(forHTTPHeaderField: "Content-Type") == "application/json",
                  let token = body?["token"], body?.count == 1,
                  token.count >= 64, token.count <= 200, token.allSatisfy({ $0.isHexDigit })
            else {
                return (status == 200 || status == 201 ? 400 : status, Data())
            }
            lock.withLock { _tokens.append(token) }
            return (201, Data(#"{"id":"row-1"}"#.utf8))
        default:
            return (404, Data())
        }
    }
}

@MainActor
struct PushCoordinatorTests {
    private let origin: ServerOrigin
    private let gate = FakePushGate()
    private let system = FakePushSystem()
    private let refused = Counter()
    private let coordinator: PushCoordinator

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        self.origin = origin
        let client = GateClient(api: APIClient(origin: origin, transport: gate.transport))
        let system = system
        let refused = refused
        coordinator = PushCoordinator(
            gate: { client }, origin: { origin }, system: system, sessionRefused: { refused.increment() })
    }

    private static let ready = Phase.ready(until: Date(timeIntervalSince1970: 4_000_000_000))
    private func token(_ byte: UInt8) -> Data { Data(repeating: byte, count: 32) }
    private func tokenHex(_ byte: UInt8) -> String { String(repeating: String(format: "%02x", byte), count: 32) }

    private func event(_ category: PushCategory, id: String = "evt-1") throws -> PushEvent {
        let name = category.rawValue
        return try #require(PushEvent(userInfo: [
            "aps": ["alert": ["loc-key": name], "category": name, "mutable-content": 1] as [String: Any],
            "v": 1, "category": name, "id": id,
        ]))
    }

    // MARK: Registration

    @Test("an open session asks for permission, registers with APNs, and sends the token as hex")
    func registers() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0xAB))
        #expect(t.system.authorizationRequests == 1)
        #expect(t.system.registrations == 1)
        #expect(t.gate.tokens == [tokenHex(0xAB)])
    }

    @Test("a token that arrives before the session is sent when the session opens, not before")
    func tokenWaitsForSession() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(.locked)
        await t.coordinator.tokenReceived(token(0x01))
        #expect(t.gate.tokens.isEmpty)
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.gate.tokens == [tokenHex(0x01)])
    }

    @Test("a changed token is registered again, an unchanged one is not")
    func reRegistersOnChange() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x01))
        await t.coordinator.tokenReceived(token(0x01))
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.gate.tokens == [tokenHex(0x01)])
        await t.coordinator.tokenReceived(token(0x02))
        #expect(t.gate.tokens == [tokenHex(0x01), tokenHex(0x02)])
    }

    @Test("a failed registration is retried when the session next opens")
    func retriesAfterFailure() async throws {
        let t = try Self()
        t.gate.configure(reachable: false)
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x03))
        #expect(t.gate.tokens.isEmpty)
        t.gate.configure(reachable: true)
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.gate.tokens == [tokenHex(0x03)])
    }

    @Test("a refusal of the session asks the app to check the session")
    func registrationRefused() async throws {
        let t = try Self()
        t.gate.configure(apnsStatus: 401)
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x04))
        #expect(t.refused.value == 1)
    }

    @Test("when alerts are not allowed the device does not register")
    func alertsDenied() async throws {
        let t = try Self()
        t.system.allowAlerts = false
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x05))
        #expect(t.system.registrations == 0)
        #expect(t.gate.tokens.isEmpty)
    }

    @Test("the permission prompt is shown once across sessions")
    func promptsOnce() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.phaseChanged(.locked)
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.system.authorizationRequests == 1)
    }

    // MARK: Revoked and signed out

    @Test("losing the device unregisters, clears notifications and sends no later token")
    func deviceLost() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x06))
        await t.coordinator.phaseChanged(.enrolment)
        #expect(t.system.unregistrations == 1)
        #expect(t.system.clears == 1)
        await t.coordinator.tokenReceived(token(0x07))
        #expect(t.gate.tokens == [tokenHex(0x06)])
    }

    @Test("after the device is lost a tap opens nothing and asks the gate nothing")
    func tapAfterLoss() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(.enrolment)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.system.opened.isEmpty)
        #expect(t.gate.transport.requests.isEmpty)
    }

    @Test("a device enrolled again registers its new token")
    func reEnrolled() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x08))
        await t.coordinator.phaseChanged(.enrolment)
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x08))
        #expect(t.gate.tokens == [tokenHex(0x08), tokenHex(0x08)])
        #expect(t.system.registrations == 2)
    }

    // MARK: Taps

    @Test("a tap loads the waiting approvals from the gate and opens the card whose id matches")
    func opensMatchingApproval() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a", "evt-1"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.system.opened.map(\.absoluteString) == ["https://eido.example.invalid:8443/queue?intent=evt-1"])
        #expect(t.gate.approvalReads == 1)
    }

    @Test("an event id is fresh, so one approval waiting is the one the tap opens")
    func opensTheOnlyApproval() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting, id: "9d1c-fresh-event"))
        #expect(t.system.opened.map(\.absoluteString) == ["https://eido.example.invalid:8443/queue?intent=intent-a"])
    }

    @Test("with several waiting and none matching, the tap opens the queue")
    func opensTheQueue() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a", "intent-b"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting, id: "9d1c-fresh-event"))
        #expect(t.system.opened.map(\.absoluteString) == ["https://eido.example.invalid:8443/queue"])
    }

    @Test("an approval that is no longer waiting shows a plain message and opens nothing")
    func nothingWaiting() async throws {
        let t = try Self()
        t.gate.configure(pending: [])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.coordinator.notice == .nothingWaiting)
        #expect(t.system.opened.isEmpty)
        t.coordinator.dismissNotice()
        #expect(t.coordinator.notice == nil)
    }

    @Test("an unreachable gate shows a plain message")
    func unreachable() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        t.gate.configure(reachable: false)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.coordinator.notice == .unreachable)
        #expect(t.system.opened.isEmpty)
    }

    @Test("an ended session shows a message and asks the app to check the session")
    func sessionEndedOnTap() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        t.gate.configure(approvalsStatus: 401)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.coordinator.notice == .sessionEnded)
        #expect(t.refused.value == 1)
    }

    @Test("a tap while locked opens the card once the session is open")
    func tapWhileLocked() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a"])
        await t.coordinator.phaseChanged(.locked)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.system.opened.isEmpty)
        #expect(t.gate.approvalReads == 0)
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.system.opened.map(\.absoluteString) == ["https://eido.example.invalid:8443/queue?intent=intent-a"])
    }

    @Test("a recovery notification opens the recovery page and an execution one opens Activity")
    func otherCategories() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.recoveryStarted))
        await t.coordinator.tapped(try t.event(.executionNotRun))
        #expect(t.system.opened.map(\.absoluteString) == [
            "https://eido.example.invalid:8443/settings/recovery",
            "https://eido.example.invalid:8443/activity",
        ])
    }

    @Test("a payload that is not id-only does nothing, not even a request to the gate")
    func foreignPayloadIgnored() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        let foreign = PushEvent(userInfo: [
            "aps": ["alert": ["loc-key": "approval_waiting"], "category": "approval_waiting"] as [String: Any],
            "v": 1, "category": "approval_waiting", "id": "evt-1", "intent": "Pay Ana 500",
        ])
        await t.coordinator.tapped(foreign)
        #expect(t.system.opened.isEmpty)
        #expect(t.coordinator.notice == nil)
        #expect(t.gate.approvalReads == 0)
    }
}
