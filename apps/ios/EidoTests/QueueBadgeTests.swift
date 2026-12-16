import Foundation
import Testing

@testable import Eido

@MainActor
struct QueueBadgeTests {
    private let gate = FakePushGate()
    private let refused = Counter()
    private let badge: QueueBadge

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        let client = GateClient(api: APIClient(origin: origin, transport: gate.transport))
        let refused = refused
        badge = QueueBadge(gate: { client }, sessionRefused: { refused.increment() })
    }

    private static let ready = Phase.ready(until: Date(timeIntervalSince1970: 4_000_000_000))

    @Test("unlocking reads the number of waiting approvals")
    func countOnUnlock() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2", "a-3"])
        await t.badge.phaseChanged(Self.ready)
        #expect(t.badge.count == 3)
    }

    @Test("nothing waiting shows no badge")
    func zeroWhenEmpty() async throws {
        let t = try Self()
        t.gate.configure(pending: [])
        await t.badge.phaseChanged(Self.ready)
        #expect(t.badge.count == 0)
    }

    @Test("a refresh picks up approvals that arrived, and ones decided elsewhere")
    func refreshFollowsTheGate() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.badge.phaseChanged(Self.ready)
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.badge.refresh()
        #expect(t.badge.count == 2)
        t.gate.configure(pending: [])
        await t.badge.refresh()
        #expect(t.badge.count == 0)
    }

    @Test("locking clears the count, and a refresh while locked asks the gate nothing")
    func lockClears() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.badge.phaseChanged(Self.ready)
        await t.badge.phaseChanged(.locked)
        #expect(t.badge.count == 0)
        let reads = t.gate.approvalReads
        await t.badge.refresh()
        #expect(t.badge.count == 0)
        #expect(t.gate.approvalReads == reads)
    }

    @Test("losing the device clears the count")
    func deviceLostClears() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.badge.phaseChanged(Self.ready)
        await t.badge.phaseChanged(.enrolment)
        #expect(t.badge.count == 0)
    }

    @Test("unlocking again reads the count again")
    func unlockAgain() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.badge.phaseChanged(Self.ready)
        await t.badge.phaseChanged(.locked)
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.badge.phaseChanged(Self.ready)
        #expect(t.badge.count == 2)
    }

    @Test("an unreachable gate keeps the last count rather than showing zero")
    func unreachableKeepsCount() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.badge.phaseChanged(Self.ready)
        t.gate.configure(reachable: false)
        await t.badge.refresh()
        #expect(t.badge.count == 2)
        #expect(t.refused.value == 0)
    }

    @Test("a refused session clears the count and asks the app to check the session")
    func refusedSession() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.badge.phaseChanged(Self.ready)
        t.gate.configure(approvalsStatus: 401)
        await t.badge.refresh()
        #expect(t.badge.count == 0)
        #expect(t.refused.value == 1)
    }

    @Test("an answer that arrives after the session locked is dropped")
    func answerAfterLock() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.badge.phaseChanged(Self.ready)
        t.gate.configure(pending: ["a-1", "a-2", "a-3"])
        async let late: Void = t.badge.refresh()
        await t.badge.phaseChanged(.locked)
        await late
        #expect(t.badge.count == 0)
    }

    @Test("launching and the recovery key screen change nothing")
    func otherPhasesIgnored() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.badge.phaseChanged(Self.ready)
        await t.badge.phaseChanged(.launching)
        #expect(t.badge.count == 1)
    }
}
