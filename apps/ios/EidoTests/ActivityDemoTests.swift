import Foundation
import Testing

@testable import Eido

/// The demo's part, read through the app's own client, so a shape the app can't read fails here.
@MainActor
struct ActivityDemoTests {
    private let gate: GateClient
    private let core: CoreClient
    private let changes: ActivityChanges

    private init() {
        let api = APIClient(origin: DemoServer.origin, transport: DemoServer())
        gate = GateClient(api: api)
        core = CoreClient(api: api)
        changes = ActivityChanges(gate: gate, changed: {}, refused: { false })
    }

    private func story(_ id: String) async throws -> ActivityStory {
        try await ActivityStoryReader(gate: gate, core: core).read(id)
    }

    @Test("the record opens with what needs Sam, and goes back two weeks")
    func record() async throws {
        let t = Self()
        let log = ActivityLog(gate: t.gate, core: t.core)
        try await log.refresh()
        #expect(log.issues.map(\.id) == ["demo-failed", "demo-altered", "demo-unsure", "demo-closed"])
        await log.readNames()
        #expect(log.issues.map { log.name($0) } == [
            "Renew the slip 22 lease", "Email to office@harbormarina.example.com", nil, "Sell the old sails",
        ])
        while log.cursor != nil { await log.showEarlier() }
        #expect(log.days.flatMap(\.deeds).contains { $0.entry.target == "demo-archive-14" })
    }

    @Test("the altered email shows the one price that changed, and discarding it settles it")
    func altered() async throws {
        let t = Self()
        let copy = try #require(try await t.story("demo-altered").copy)
        #expect(copy.fields.filter(\.isChanged).map(\.spokenChange) == ["Message changed from $412.80 to $912.80"])
        await t.changes.discard("demo-altered", kind: "email.send")
        #expect(try await t.story("demo-altered").lastStep == "You discarded it")
    }

    @Test("the approved copy comes back as one proposal that checks out, and is always signed")
    func again() async throws {
        let t = Self()
        let copy = try #require(try await t.story("demo-altered").copy)
        #expect(copy.altered.canResend)
        let made = try #require(await t.changes.again(copy))
        #expect(await t.changes.again(copy) == made)
        let approval = try CheckedApproval(try await t.gate.activityResend("demo-altered"))
        #expect(approval.args["to"]?.strings == ["office@harbormarina.example.com"])
        #expect(approval.args["body"]?.string?.contains("$412.80") == true)
        #expect(approval.needsFace)
        #expect(try await t.gate.waitingApprovals().contains { $0.id == made })
    }

    @Test("discarding an altered change takes the proposal made from it away too")
    func discardResent() async throws {
        let t = Self()
        let copy = try #require(try await t.story("demo-altered").copy)
        let made = try #require(await t.changes.again(copy))
        await t.changes.discard("demo-altered", kind: "email.send")
        #expect(try await t.gate.waitingApprovals().contains { $0.id == made } == false)
    }

    @Test("an altered change whose new proposal was turned down can still be let go")
    func discardTurnedDown() async throws {
        let t = Self()
        let copy = try #require(try await t.story("demo-altered").copy)
        let made = try #require(await t.changes.again(copy))
        let answer = try await t.gate.decide(RejectBody(intentId: made, reasonCode: nil))
        #expect(answer.state == .rejected)
        let after = try #require(try await t.story("demo-altered").copy)
        #expect(!after.isSettled)
        #expect(!after.altered.canResend)
        await t.changes.discard("demo-altered", kind: "email.send")
        #expect(try await t.story("demo-altered").lastStep == "You discarded it")
    }

    @Test("what failed runs when tried again, and can then be undone")
    func tryAgain() async throws {
        let t = Self()
        await t.changes.tryAgain("demo-failed")
        #expect(try await t.story("demo-failed").canUndo)
        await t.changes.undo("demo-failed")
        #expect(try await t.story("demo-failed").ending == .undone)
    }
}
