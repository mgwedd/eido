import Foundation
import Testing

@testable import Eido

private let repliesLocale = Locale(identifier: "en_US")

@MainActor
struct RepliesModelTests {
    private let server = FakeDayServer()
    private let changed = Counter()
    private let model: RepliesModel

    private init() throws {
        let api = try server.api()
        let changed = changed
        model = RepliesModel(
            core: CoreClient(api: api), gate: GateClient(api: api), changed: { changed.increment() },
            refused: { false })
    }

    private func list(_ rows: [String]) {
        server.answer("/api/core/mail", #"{"needsReply":[\#(rows.joined(separator: ","))]}"#)
    }

    private func row(_ id: Int, ids: [Int]? = nil, drafts: Int = 0, live: String = "null", kind: String = "mail") -> String {
        let all = (ids ?? [id]).map(String.init).joined(separator: ",")
        return #"{"row":{"kind":"\#(kind)","documentId":"d\#(id)","sender":{"name":null,"address":"ada@example.com"},"subject":"Slides","date":"2026-10-14T12:00:00Z"},"obligationId":\#(id),"obligationIds":[\#(all)],"deadline":null,"preparation":"ready","drafts":\#(drafts),"live":\#(live)}"#
    }

    private func live(_ kind: String, _ state: String) -> String {
        #"{"intentId":"i-1","kind":"\#(kind)","tier":"approval","state":"\#(state)"}"#
    }

    private func first() async throws -> OwedReply {
        await model.owed.refresh()
        return try #require(model.owedRows.first)
    }

    private func bodies() throws -> [JSONValue] {
        try server.transport.requests.filter { $0.httpMethod == "POST" }.map { request in
            try JSONDecoder().decode(JSONValue.self, from: request.httpBody ?? Data())
        }
    }

    @Test("a row stands where the gate says its proposal does", arguments: [
        ("email.reply", "pending", RepliesModel.Standing.waits("i-1")), ("email.draft", "executed", .draftSaved("i-1")),
        ("email.reply", "executed", .sent("i-1")), ("email.reply", "approved", .inHand("i-1")),
        ("email.reply", "rejected", .open), ("email.reply", "a_new_state", .inHand("i-1")),
    ])
    func standing(kind: String, state: String, expected: RepliesModel.Standing) async throws {
        let t = try Self()
        t.list([t.row(1, live: t.live(kind, state))])
        let reply = try await t.first()
        #expect(t.model.standing(reply) == expected)
    }

    @Test("a chosen text is sent for approval word for word, and the proposal opens")
    func chosenText() async throws {
        let t = try Self()
        t.list([t.row(1, drafts: 2)])
        let reply = try await t.first()
        t.server.answer("/api/core/replies/draft", #"{"intentId":"i-9","tier":"approval","state":"pending","activityHref":"/?open=done&intent=i-9","created":true,"kind":"email.reply"}"#)
        #expect(await t.model.draft(reply, text: "Yes, Thursday.") == "i-9")
        #expect(try t.bodies() == [["obligationId": 1, "body": "Yes, Thursday.", "send": true]])
        #expect(t.model.standing(reply) == .waits("i-9"))
        #expect(t.changed.value == 1)
    }

    @Test("a draft by the model is saved, not sent, and nothing opens")
    func modelDraft() async throws {
        let t = try Self()
        t.list([t.row(1)])
        let reply = try await t.first()
        t.server.answer("/api/core/replies/draft", #"{"intentId":"i-9","tier":"auto","state":"executed","activityHref":"/?open=done&intent=i-9","created":true,"kind":"email.draft"}"#)
        #expect(await t.model.draft(reply) == nil)
        #expect(try t.bodies() == [["obligationId": 1]])
        #expect(t.model.standing(reply) == .draftSaved("i-9"))
    }

    @Test("what core answered counts only until the list is read again")
    func turnedDownLater() async throws {
        let t = try Self()
        t.list([t.row(1)])
        let reply = try await t.first()
        t.server.answer("/api/core/replies/draft", #"{"intentId":"i-9","tier":"approval","state":"pending","activityHref":"/?open=done&intent=i-9","created":true,"kind":"email.draft"}"#)
        _ = await t.model.draft(reply)
        let again = try await t.first()
        #expect(t.model.standing(again) == .open)
    }

    @Test("a refusal says why, and one that may have worked reads the list again", arguments: [
        ("connector_paused", ReplyProblem.stopped, 0), ("no_draft", .noDraft, 0), ("draft_exists", .exists, 1),
        ("rate_limited", .tooMany, 0), ("invalid_transition", .closed, 0), ("unconfirmed", .noAnswer, 1),
    ])
    func refusals(code: String, problem: ReplyProblem, reads: Int) async throws {
        let t = try Self()
        t.list([t.row(1)])
        let reply = try await t.first()
        t.server.answer("/api/core/replies/draft", #"{"error":{"code":"\#(code)","message":"No."}}"#, status: 409)
        #expect(await t.model.draft(reply) == nil)
        #expect(t.model.work(1) == .draftFailed(problem))
        #expect(t.changed.value == reads)
    }

    @Test("a server error is no answer: the reply may be in line", arguments: [
        (503, "busy"), (503, "gate_unavailable"), (500, "internal"),
    ])
    func serverError(status: Int, code: String) async throws {
        let t = try Self()
        t.list([t.row(1)])
        let reply = try await t.first()
        t.server.answer("/api/core/replies/draft", #"{"error":{"code":"\#(code)","message":"No."}}"#, status: status)
        #expect(await t.model.draft(reply) == nil)
        #expect(t.model.work(1) == .draftFailed(.noAnswer))
        #expect(t.changed.value == 1)
    }

    @Test("a text with a gap left in it, or with nothing in it, is not finished", arguments: [
        ("See you at 7.", true), ("See you at [[time]].", false), ("See you at time]].", false), (" \n", false),
    ])
    func gaps(text: String, isFinished: Bool) { #expect(RepliesModel.isFinished(text) == isFinished) }

    @Test("taking a thread off the list closes each of its replies, and Undo opens those again")
    func settleAll() async throws {
        let t = try Self()
        t.list([t.row(3, ids: [3, 2, 1])])
        let reply = try await t.first()
        t.server.answer("/api/core/obligations/3/resolve", #"{"id":3,"status":"done"}"#)
        // Closed since the list was read. That is as it should be, and not this iPhone's to undo.
        t.server.answer("/api/core/obligations/2/resolve", #"{"error":{"code":"invalid_transition","message":"No."}}"#, status: 409)
        t.server.answer("/api/core/obligations/1/resolve", #"{"id":1,"status":"done"}"#)
        await t.model.settle(reply)
        #expect(t.model.work(3) == .settled(canUndo: true, problem: nil))
        #expect(t.model.owedCount == 0)
        t.list([])
        await t.model.owed.refresh()
        #expect(t.model.owedRows.map(\.id) == [3])

        t.server.answer("/api/core/obligations/3/reopen", #"{"id":3,"status":"open"}"#)
        t.server.answer("/api/core/obligations/1/reopen", #"{"id":1,"status":"open"}"#)
        await t.model.undo(3)
        #expect(t.server.asked.filter { $0.contains("reopen") } == [
            "POST /api/core/obligations/3/reopen", "POST /api/core/obligations/1/reopen",
        ])
        #expect(t.model.owedCount == 1)
        // Answered from elsewhere since: the next read leaves it out for good.
        await t.model.owed.refresh()
        #expect(t.model.owedRows.isEmpty)
    }

    @Test("a change that stopped halfway is said, and trying again closes only the rest")
    func settleHalfway() async throws {
        let t = try Self()
        t.list([t.row(2, ids: [2, 1])])
        let reply = try await t.first()
        t.server.answer("/api/core/obligations/2/resolve", #"{"id":2,"status":"done"}"#)
        t.server.answer("/api/core/obligations/1/resolve", #"{"error":{"code":"busy","message":"No."}}"#, status: 503)
        await t.model.settle(reply)
        #expect(t.model.work(2) == .settleFailed(.noAnswer))
        #expect(t.model.owedCount == 1)
        t.server.answer("/api/core/obligations/1/resolve", #"{"id":1,"status":"done"}"#)
        await t.model.settle(reply)
        #expect(t.model.isSettled(2))
        #expect(t.server.asked.filter { $0 == "POST /api/core/obligations/2/resolve" }.count == 1)
    }

    @Test("a thread that is owed again after it was taken off is open again")
    func owedAgain() async throws {
        let t = try Self()
        t.list([t.row(1)])
        let reply = try await t.first()
        t.server.answer("/api/core/obligations/1/resolve", #"{"id":1,"status":"done"}"#)
        await t.model.settle(reply)
        await t.model.owed.refresh()
        #expect(t.model.work(1) == nil)
        #expect(t.model.owedCount == 1)
        // Taking it off again asks the Mac again.
        await t.model.settle(reply)
        #expect(t.server.asked.filter { $0 == "POST /api/core/obligations/1/resolve" }.count == 2)
    }

    @Test("without a model on the Mac nothing is prepared, and that is no failure")
    func noModel() async throws {
        let t = try Self()
        t.list([t.row(1, drafts: 1)])
        let reply = try await t.first()
        await t.model.prepare(reply)
        let loader = try #require(t.model.prepared[1])
        #expect(loader.problem == nil)
        let answer = try #require(loader.value)
        #expect(answer == nil)
    }

    @Test("mail that is not read is named, and one never set up is not")
    func missingMail() async throws {
        let t = try Self()
        t.server.answer("/api/gate/connector-settings", """
        {"connectors":[{"name":"gmail","enabled":true,"health":"degraded"},
        {"name":"proton-mail","enabled":false,"health":"open","credentialStored":false},
        {"name":"drive","enabled":false,"health":"open"}]}
        """)
        await t.model.connections.refresh()
        #expect(t.model.missingMail == "Gmail is not working, so its newest mail is not here.")
    }
}

struct ReplyWordsTests {
    private func item(_ action: String, title: String? = nil) throws -> DueItem {
        let named = title.map { #","title":"\#($0)""# } ?? ""
        return try JSONDecoder().decode(DueItem.self, from: Data(#"""
        {"id":1,"action":"\#(action)","party":"Gale Mutual","dueAt":null,"direction":"waiting","entity":{"id":"e","name":"Me","tag":"me"},"source":{"documentId":"d"\#(named)}}
        """#.utf8))
    }

    @Test("what a reply is about is the mail's title, else what follows the name")
    func subject() throws {
        #expect(try ReplyWords.subject(item("Waiting on Gale Mutual: Proof of cover", title: "Your policy")) == "Your policy")
        #expect(try ReplyWords.subject(item("Waiting on Gale Mutual: Proof: page 2", title: " ")) == "Proof: page 2")
        #expect(try ReplyWords.subject(item("Something else: here")) == "Something else: here")
    }

    @Test("how long someone waits is counted in days of the calendar, not in hours", arguments: [
        ("2026-10-18T07:00:00Z", "came today"), ("2026-10-17T23:50:00Z", "waiting 1 day"),
        ("2026-10-14T12:00:00Z", "waiting 4 days"),
    ])
    func waiting(sent: String, words: String) throws {
        let now = try #require(ISODate.parse("2026-10-18T08:00:00Z"))
        #expect(ReplyWords.waiting(since: sent, now: now, zone: .gmt) == words)
    }

    @Test("an answer the owner waits for is counted from the message it is to", arguments: [
        ("2026-10-18T07:00:00Z", "waiting since today"), ("2026-10-14T12:00:00Z", "waiting 4 days"),
    ])
    func awaited(sent: String, words: String) throws {
        let now = try #require(ISODate.parse("2026-10-18T08:00:00Z"))
        #expect(ReplyWords.awaited(since: sent, now: now, zone: .gmt) == words)
    }

    @Test("a mail with no date does not get one")
    func noDate() {
        #expect(ReplyWords.waiting(since: nil, now: Date(), zone: .gmt) == nil)
        #expect(ReplyWords.waiting(since: "yesterday", now: Date(), zone: .gmt) == nil)
    }

    @Test("when an answer was to be expected", arguments: [
        ("2026-10-15", "expected 3 days ago"), ("2026-10-17", "expected yesterday"),
        ("2026-10-18", "expected by today"), ("2026-10-20", "expected by Oct 20"),
    ])
    func expected(day: String, words: String) throws {
        let today = try #require(DueDay("2026-10-18"))
        #expect(ReplyWords.expected(DueDay(day), today: today, locale: repliesLocale) == words)
    }
}
