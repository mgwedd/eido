import Foundation
import Testing

@testable import Eido

@MainActor
struct WaitingListTests {
    private let gate = FakePushGate()
    private let refused = Counter()
    private let waiting: WaitingList

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        let client = GateClient(api: APIClient(origin: origin, transport: gate.transport))
        let refused = refused
        waiting = WaitingList(gate: client, sessionRefused: { refused.increment() })
    }

    @Test("a refresh picks up approvals that arrived, and ones decided elsewhere")
    func refreshFollowsTheGate() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.waiting.refresh()
        #expect(t.waiting.items.map(\.id) == ["a-1", "a-2"])
        t.gate.configure(pending: ["a-2"])
        await t.waiting.refresh()
        #expect(t.waiting.items.map(\.id) == ["a-2"])
    }

    @Test("before the first answer the list is not known to be empty")
    func notLoadedYet() async throws {
        let t = try Self()
        t.gate.configure(reachable: false)
        await t.waiting.refresh()
        #expect(!t.waiting.hasLoaded)
        #expect(t.waiting.problem == .offline)
        t.gate.configure(pending: [], reachable: true)
        await t.waiting.refresh()
        #expect(t.waiting.hasLoaded)
        #expect(t.waiting.problem == nil)
    }

    @Test("a Mac that can't be reached keeps the last list and says so")
    func unreachableKeepsTheList() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1", "a-2"])
        await t.waiting.refresh()
        t.gate.configure(reachable: false)
        await t.waiting.refresh()
        #expect(t.waiting.count == 2)
        #expect(t.waiting.problem == .offline)
        #expect(t.refused.value == 0)
    }

    @Test("when the gate cut the list, the count is of all that wait and the list says so")
    func cutList() async throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let row = #"{"id":"a","kind":"email.send","origin":"task","createdAt":"2026-05-01T10:00:00.000Z","confirm":"passkey"}"#
        let transport = FakeTransport { _ in (200, Data(#"{"intents":[\#(row)],"total":620}"#.utf8)) }
        let waiting = WaitingList(
            gate: GateClient(api: APIClient(origin: origin, transport: transport)), sessionRefused: {})
        await waiting.refresh()
        #expect(waiting.count == 620)
        #expect(WaitingQueue.cut(listed: waiting.items.count, of: waiting.count) == "These are the newest 1 of 620.")
        #expect(WaitingQueue.cut(listed: 3, of: 3) == nil)
        #expect(waiting.items.map { WaitingQueue.badge($0)?.spoken } == ["Needs Face ID"])
    }

    @Test("what is left after a decision is known only once the list came back without it")
    func left() async throws {
        let t = try Self()
        #expect(t.waiting.left(after: ["a-1"]) == nil)
        t.gate.configure(pending: ["a-1", "a-2", "a-3"])
        await t.waiting.refresh()
        #expect(t.waiting.left(after: ["a-1"]) == nil)
        t.gate.configure(pending: ["a-2", "a-3"])
        await t.waiting.refresh()
        #expect(t.waiting.left(after: ["a-1"]) == 2)
        #expect(t.waiting.left(after: ["a-1", "a-3"]) == nil)
        t.gate.configure(pending: [])
        await t.waiting.refresh()
        #expect(t.waiting.left(after: ["a-1", "a-3"]) == 0)
        // An old list says nothing about what waits now.
        t.gate.configure(reachable: false)
        await t.waiting.refresh()
        #expect(t.waiting.left(after: ["a-1"]) == nil)
    }

    @Test("a refused session clears the list and asks the app to check the session")
    func refusedSession() async throws {
        let t = try Self()
        t.gate.configure(pending: ["a-1"])
        await t.waiting.refresh()
        t.gate.configure(approvalsStatus: 401)
        await t.waiting.refresh()
        #expect(t.waiting.items.isEmpty)
        #expect(t.waiting.count == 0)
        #expect(t.refused.value == 1)
    }
}
