import Foundation
import Testing

@testable import Eido

/// A stand-in for the system: records what the coordinator asked of it.
@MainActor
final class FakePushSystem: PushSystem {
    /// What the owner allows, and says when asked.
    var allowed = AlertPermission.allowed
    var saysYes = true
    private(set) var authorizationRequests = 0
    private(set) var registrations = 0
    private(set) var unregistrations = 0
    private(set) var clears = 0

    func permission() async -> AlertPermission { allowed }
    func requestAuthorization() async -> Bool {
        authorizationRequests += 1
        allowed = saysYes ? .allowed : .off
        return saysYes
    }
    func registerForRemoteNotifications() { registrations += 1 }
    func unregisterForRemoteNotifications() { unregistrations += 1 }
    func clearDeliveredNotifications() { clears += 1 }
}

/// The cards a tap opened, in order.
@MainActor
final class Opened {
    var things: [ThingRef] = []
}

/// A gate that answers the routes push uses, and checks the bodies the way the gate does:
/// `POST /push/apns` takes exactly `{token}` with 32 to 100 bytes of hex, and
/// `POST /push/apns/remove` takes exactly `{}` and drops the session's device's tokens.
final class FakePushGate: @unchecked Sendable {
    private let lock = NSLock()
    private var _pending: [String] = []
    private var _apnsStatus = 200
    private var _approvalsStatus = 200
    private var _reachable = true
    private var _tokens: [String] = []
    private var _removeStatus = 200
    private var _removals = 0

    func configure(
        pending: [String]? = nil, apnsStatus: Int? = nil, approvalsStatus: Int? = nil, removeStatus: Int? = nil,
        reachable: Bool? = nil
    ) {
        lock.withLock {
            if let pending { _pending = pending }
            if let apnsStatus { _apnsStatus = apnsStatus }
            if let removeStatus { _removeStatus = removeStatus }
            if let approvalsStatus { _approvalsStatus = approvalsStatus }
            if let reachable { _reachable = reachable }
        }
    }

    var tokens: [String] { lock.withLock { _tokens } }
    /// How many removals the gate accepted.
    var removals: Int { lock.withLock { _removals } }

    /// How many times the app asked for the waiting approvals.
    var approvalReads: Int { transport.requests.filter { $0.url?.path == "/api/gate/approvals" }.count }

    lazy var transport = FakeTransport { [self] request in try handle(request) }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        guard lock.withLock({ _reachable }) else { throw URLError(.notConnectedToInternet) }
        switch (request.httpMethod ?? "", request.url?.path ?? "") {
        case ("GET", "/api/gate/approvals"):
            let (status, pending) = lock.withLock { (_approvalsStatus, _pending) }
            guard status == 200 else { return (status, Data()) }
            let intents = pending.map { [
                "id": $0, "kind": "email.send", "state": "pending", "tier": "approval", "origin": "task",
                "createdAt": "2026-12-01T09:00:00.000Z",
            ] }
            return (200, (try? JSONSerialization.data(withJSONObject: ["intents": intents])) ?? Data())
        case ("POST", "/api/gate/push/apns"):
            let status = lock.withLock { _apnsStatus }
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: String] }
            guard status == 200 || status == 201, request.value(forHTTPHeaderField: "Content-Type") == "application/json",
                  let token = body?["token"], body?.count == 1,
                  token.count >= 64, token.count <= 200, token.allSatisfy({ $0.isHexDigit })
            else {
                let refusal = status == 200 || status == 201 ? 400 : status
                let code = [400: "invalid_request", 503: "unavailable"][refusal] ?? "refused"
                return (refusal, Data(#"{"code":"\#(code)"}"#.utf8))
            }
            lock.withLock { _tokens.append(token) }
            return (201, Data(#"{"id":"row-1"}"#.utf8))
        case ("POST", "/api/gate/push/apns/remove"):
            let status = lock.withLock { _removeStatus }
            guard status == 200 else { return (status, Data()) }
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            guard request.value(forHTTPHeaderField: "Content-Type") == "application/json", body?.isEmpty == true
            else { return (400, Data()) }
            let removed = lock.withLock {
                let removed = _tokens.count
                _tokens.removeAll()
                _removals += 1
                return removed
            }
            return (200, Data(#"{"removed":\#(removed)}"#.utf8))
        default:
            return (404, Data())
        }
    }
}

@MainActor
struct PushCoordinatorTests {
    private let gate = FakePushGate()
    private let system = FakePushSystem()
    private let refused = Counter()
    private let opened = Opened()
    private let held = Held()
    private let client: GateClient
    private let coordinator: PushCoordinator

    /// Whether the session waits for the gate's word.
    @MainActor
    private final class Held { var isHeld = false }

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        let client = GateClient(api: APIClient(origin: origin, transport: gate.transport))
        let system = system
        let refused = refused
        let opened = opened
        let held = held
        self.client = client
        coordinator = PushCoordinator(
            gate: { client }, open: { opened.things.append($0) }, system: system, sessionRefused: { refused.increment() },
            isHeld: { held.isHeld })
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

    @Test("where alerts are allowed an open session registers with APNs and sends the token as hex, and asks nothing")
    func registers() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0xAB))
        #expect(t.system.authorizationRequests == 0)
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
        t.system.allowed = .off
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x05))
        #expect(t.system.registrations == 0)
        #expect(t.gate.tokens.isEmpty)
    }

    @Test("alerts that the owner turned on in the iPhone's settings are followed when the app comes back")
    func turnedOnElsewhere() async throws {
        let t = try Self()
        t.system.allowed = .off
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.system.registrations == 0)
        t.system.allowed = .allowed
        await t.coordinator.sessionConfirmed()
        #expect(t.system.registrations == 1)
        await t.coordinator.tokenReceived(token(0x05))
        #expect(t.gate.tokens == [tokenHex(0x05)])
    }

    // MARK: Asking for permission

    @Test("unlocking asks for nothing, and the owner is asked once, after a decision")
    func asksAfterADecision() async throws {
        let t = try Self()
        t.system.allowed = .notAsked
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.system.authorizationRequests == 0)
        #expect(t.system.registrations == 0)
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 1)
        #expect(t.system.registrations == 1)
        await t.coordinator.tokenReceived(token(0x0D))
        #expect(t.gate.tokens == [tokenHex(0x0D)])
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 1)
    }

    @Test("a no is kept: nothing registers and nobody asks again")
    func declined() async throws {
        let t = try Self()
        t.system.allowed = .notAsked
        t.system.saysYes = false
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.offerAlerts()
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 1)
        #expect(t.system.registrations == 0)
    }

    @Test("a Mac that can't send alerts, or does not say that it can, has nobody asked")
    func macCannotSend() async throws {
        let t = try Self()
        t.system.allowed = .notAsked
        t.gate.configure(apnsStatus: 503)
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.offerAlerts()
        t.gate.configure(reachable: false)
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 0)
        // It got a key meanwhile.
        t.gate.configure(apnsStatus: 200, reachable: true)
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 1)
    }

    @Test("nobody is asked over the lock screen or a session that waits for the gate's word")
    func asksOnlyInTheOpen() async throws {
        let t = try Self()
        t.system.allowed = .notAsked
        await t.coordinator.phaseChanged(.locked)
        await t.coordinator.offerAlerts()
        await t.coordinator.phaseChanged(Self.ready)
        t.held.isHeld = true
        await t.coordinator.offerAlerts()
        #expect(t.system.authorizationRequests == 0)
        #expect(t.gate.transport.requests.isEmpty)
    }

    // MARK: Answering the system

    @Test("the system hears that an alert was dealt with on the main thread, once it was")
    func answersOnMain() async {
        let worked = Counter()
        let (isMain, count) = await withCheckedContinuation { (continuation: CheckedContinuation<(Bool, Int), Never>) in
            DispatchQueue.global().async {
                PushAppDelegate.onMain {
                    worked.increment()
                } then: {
                    continuation.resume(returning: (Thread.isMainThread, worked.value))
                }
            }
        }
        #expect(isMain)
        #expect(count == 1)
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
        #expect(t.opened.things.isEmpty)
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

    @Test("signing out stops push here and asks the gate to drop this device's token with the old session's cookies")
    func signOut() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tokenReceived(token(0x09))
        await t.coordinator.signOut(from: t.client, carrying: ["Cookie": "eido_gate_session=1"])
        #expect(t.gate.removals == 1)
        #expect(t.gate.tokens.isEmpty)
        let removal = try #require(t.gate.transport.requests.last)
        #expect(removal.url?.path == "/api/gate/push/apns/remove")
        #expect(removal.httpBody.map { String(decoding: $0, as: UTF8.self) } == "{}")
        #expect(removal.value(forHTTPHeaderField: "Cookie") == "eido_gate_session=1")
        #expect(t.system.unregistrations == 1)
        #expect(t.system.clears == 1)
        await t.coordinator.tokenReceived(token(0x0A))
        #expect(t.gate.tokens.isEmpty)
    }

    @Test("sign-out still stops push here when the gate refuses or cannot be reached")
    func signOutWithoutGate() async throws {
        for configure in [{ (gate: FakePushGate) in gate.configure(removeStatus: 403) },
                          { (gate: FakePushGate) in gate.configure(reachable: false) }] {
            let t = try Self()
            await t.coordinator.phaseChanged(Self.ready)
            await t.coordinator.tokenReceived(token(0x0B))
            configure(t.gate)
            await t.coordinator.signOut(from: t.client, carrying: ["Cookie": "eido_gate_session=1"])
            #expect(t.gate.removals == 0)
            #expect(t.system.unregistrations == 1)
            #expect(t.system.clears == 1)
            #expect(t.refused.value == 0)
            t.gate.configure(reachable: true)
            await t.coordinator.tokenReceived(token(0x0C))
            #expect(t.gate.tokens == [tokenHex(0x0B)])
        }
    }

    // MARK: Taps

    @Test("with several waiting, a tap opens exactly the approval the push names")
    func opensMatchingApproval() async throws {
        let t = try Self()
        let named = "5e0c7a52-2b1f-4c3d-8e9a-0f1b2c3d4e5f"
        t.gate.configure(pending: ["a1d0e6f4-0000-4000-8000-000000000001", named, "c9b8a7f6-0000-4000-8000-000000000003"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting, id: named))
        #expect(t.opened.things == [ThingRef(.waiting, ["intent": named])])
        #expect(t.gate.approvalReads == 1)
    }

    @Test("a push naming an approval no longer waiting, with one other waiting, opens that one")
    func opensTheOnlyApproval() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting, id: "9d1c-fresh-event"))
        #expect(t.opened.things == [ThingRef(.waiting, ["intent": "intent-a"])])
    }

    @Test("with several waiting and none the one the push names, the tap opens the whole list")
    func opensTheQueue() async throws {
        let t = try Self()
        t.gate.configure(pending: ["intent-a", "intent-b"])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting, id: "9d1c-fresh-event"))
        #expect(t.opened.things == [ThingRef(.waiting)])
    }

    @Test("an approval that is no longer waiting shows a plain message and opens nothing")
    func nothingWaiting() async throws {
        let t = try Self()
        t.gate.configure(pending: [])
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.approvalWaiting))
        #expect(t.coordinator.notice == .nothingWaiting)
        #expect(t.opened.things.isEmpty)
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
        #expect(t.opened.things.isEmpty)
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
        #expect(t.opened.things.isEmpty)
        #expect(t.gate.approvalReads == 0)
        await t.coordinator.phaseChanged(Self.ready)
        #expect(t.opened.things == [ThingRef(.waiting, ["intent": "intent-a"])])
    }

    @Test("a tap that brings the app back opens its card only after the gate said that the session runs")
    func tapWhileHeld() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        t.held.isHeld = true
        await t.coordinator.tapped(try t.event(.connectorStopped))
        await t.coordinator.sessionConfirmed()
        #expect(t.opened.things.isEmpty)
        t.held.isHeld = false
        await t.coordinator.sessionConfirmed()
        #expect(t.opened.things == [ThingRef(.connections)])
        // Once.
        await t.coordinator.sessionConfirmed()
        #expect(t.opened.things.count == 1)
    }

    @Test("each other notification opens its own card: recovery, what eido did, and connections")
    func otherCategories() async throws {
        let t = try Self()
        await t.coordinator.phaseChanged(Self.ready)
        await t.coordinator.tapped(try t.event(.recoveryStarted))
        await t.coordinator.tapped(try t.event(.executionNotRun))
        await t.coordinator.tapped(try t.event(.connectorStopped))
        await t.coordinator.tapped(try t.event(.manyChanges, id: "run-1"))
        #expect(t.opened.things == [
            ThingRef(.recovery), ThingRef(.done), ThingRef(.connections), ThingRef(.done, ["run": "run-1"]),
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
        #expect(t.opened.things.isEmpty)
        #expect(t.coordinator.notice == nil)
        #expect(t.gate.approvalReads == 0)
    }
}
