import Foundation
import Testing

@testable import Eido

/// The demo answers in the shapes the app reads, and what is done in it stays done.
@MainActor
struct DayDemoTests {
    private let core = CoreClient(api: APIClient(origin: DemoServer.origin, transport: DemoServer()))

    @Test("the demo's day has events at once, a run that folds and an all-day one")
    func day() async throws {
        let day = try await core.dayEvents()
        let plan = DayPlan(events: day.events, day: day.interval, now: day.interval.start)
        #expect(plan.allDay.map(\.name) == ["Harbor open day"])
        #expect(plan.tracks == 3)
        let runs = plan.ahead.compactMap { group -> [String]? in
            if case .run(let events) = group { events.map(\.name) } else { nil }
        }
        #expect(runs == [["Check-in", "Budget", "Call with the yard", "Planning"]])
    }

    @Test("a bill of the demo leaves the list when it is done and comes back when that is undone")
    func bills() async throws {
        let before = try await core.openDueItems().items
        let late = try #require(before.first)
        #expect(before.contains { $0.looksPaid != nil })
        #expect(before.contains { $0.amount != nil })
        try await core.changeDueItem(late.id, .done)
        let after = try await core.openDueItems().items
        #expect(after.count == before.count - 1)
        let closed = try await core.dueItem(late.id)
        #expect(closed?.status == "done")
        try await core.changeDueItem(late.id, .reopen)
        let again = try await core.openDueItems().items
        #expect(again == before)
    }

    @Test("the demo's brief, replies and drafts can be read and used")
    func briefAndReplies() async throws {
        let latest = try await core.latestBrief()
        let brief = try #require(latest)
        #expect(!brief.mainLines.isEmpty && !brief.laterLines.isEmpty)
        let owed = try await core.owedReplies()
        let marina = try #require(owed.first { $0.who == "Harbor Marina" })
        #expect(marina.live == nil)
        let draft = try await core.draftReply(ReplyDraftBody(obligationId: marina.obligationId))
        #expect(draft.state == "executed")
        let after = try await core.owedReplies().first { $0.id == marina.id }
        #expect(after?.live?.intentId == draft.intentId)
        let kai = try #require(owed.first { $0.who == "Kai Mercer" })
        let prepared = try await core.preparedReply(kai.id)
        #expect(prepared?.options.map(\.outcome) == ["Say yes", "Ask for a later time"])
    }
}
