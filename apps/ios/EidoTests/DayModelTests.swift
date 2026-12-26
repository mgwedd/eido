import Foundation
import Testing

@testable import Eido

/// Core and the gate with fixed answers by path. A path with none is a 404.
final class FakeDayServer: @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [String: (status: Int, body: String)] = [:]
    private var _asked: [String] = []

    func answer(_ path: String, _ body: String, status: Int = 200) {
        lock.withLock { answers[path] = (status, body) }
    }

    /// Method, path and query of every request, in order.
    var asked: [String] { lock.withLock { _asked } }

    lazy var transport = FakeTransport { [self] request in
        let path = request.url?.path ?? ""
        let query = request.url?.query.map { "?\($0)" } ?? ""
        return lock.withLock {
            _asked.append("\(request.httpMethod ?? "") \(path)\(query)")
            // The longest match first: with its query, then without.
            let found = answers[path + query] ?? answers[path] ?? (404, #"{"error":{"code":"not_found","message":"No."}}"#)
            return (found.status, Data(found.body.utf8))
        }
    }

    func api() throws -> APIClient {
        APIClient(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), transport: transport)
    }
}

@MainActor
struct DayModelTests {
    private let server = FakeDayServer()
    private let model: DayModel

    private init() throws {
        let api = try server.api()
        model = DayModel(core: CoreClient(api: api), gate: GateClient(api: api), refused: { false })
    }

    private func calendar(available: Bool = true) {
        let state = available
            ? #""appleCalendarAvailable":true"# : #""appleCalendarAvailable":false,"unavailableCause":"open""#
        server.answer("/api/core/today/events", """
        {"timezone":"America/New_York","date":"2026-10-18",\(state),"events":[]}
        """)
    }

    private func entry(_ action: String, _ ts: String, undo: String = "none") -> String {
        #"{"seq":1,"ts":"\#(ts)","actor":"executor","displayActor":"auto","action":"\#(action)","target":"x","detailHash":"0","undo":"\#(undo)"}"#
    }

    @Test("only changes that went through today and still stand are counted, across pages")
    func done() async throws {
        let t = try Self()
        t.calendar()
        let now = Date()
        func ago(_ hours: Double) -> String {
            now.addingTimeInterval(-hours * 3600).formatted(.iso8601)
        }
        t.server.answer("/api/gate/audit?view=actions&limit=50", """
        {"entries":[\(t.entry("execute", ago(1))),\(t.entry("execute.failed.upstream", ago(1))),
        \(t.entry("execute", ago(2), undo: "done")),\(t.entry("intent.proposed", ago(2)))],"nextBefore":40}
        """)
        t.server.answer("/api/gate/audit?view=actions&limit=50&before=40", """
        {"entries":[\(t.entry("execute", ago(3), undo: "available")),\(t.entry("execute", ago(30)))],"nextBefore":9}
        """)
        await t.model.done.refresh()
        #expect(t.model.done.value?.times.count == 2)
        #expect(t.model.done.value?.isCut == false)
        // It stopped at the entry from before the day, though the gate had more.
        #expect(t.server.asked.count == 2)
    }

    @Test("a change from before the owner's midnight is not one of today")
    func doneToday() async throws {
        let t = try Self()
        t.calendar()
        await t.model.events.refresh()
        // Midnight in New York is 4 AM in UTC.
        let before = try #require(ISODate.parse("2026-10-18T03:59:00Z"))
        let after = try #require(ISODate.parse("2026-10-18T04:01:00Z"))
        t.model.done.set(DayDone(times: [after, before], isCut: false))
        #expect(t.model.doneCount(after) == 1)
    }

    @Test("no brief yet is an answer, not a failure")
    func noBrief() async throws {
        let t = try Self()
        await t.model.brief.refresh()
        #expect(t.model.brief.problem == nil)
        let answer = try #require(t.model.brief.value)
        #expect(answer == nil)
    }

    @Test("the calendar's own connection is not said twice")
    func calendarStopped() async throws {
        let t = try Self()
        let connections = #"{"connectors":[{"name":"apple-eventkit","enabled":true,"health":"open"},"#
            + #"{"name":"drive","enabled":true,"health":"open"}]}"#
        t.server.answer("/api/gate/connector-settings", connections)
        await t.model.connections.refresh()
        t.calendar(available: true)
        await t.model.events.refresh()
        #expect(t.model.stopped.map(\.name) == ["apple-eventkit", "drive"])
        t.calendar(available: false)
        await t.model.events.refresh()
        #expect(t.model.stopped.map(\.name) == ["drive"])
    }

    @Test("a reply that has a day is not listed as something due")
    func dueWithoutReplies() async throws {
        let t = try Self()
        func entry(_ id: Int, _ day: String, _ direction: String) -> String {
            #"{"id":\#(id),"entity":{"id":"e","kind":"personal","name":"Me","tag":"me"},"action":"A\#(id)","party":null,"dueAt":"\#(day)","direction":\#(direction),"source":{"documentId":"d","span":{"start":0,"end":1}}}"#
        }
        t.server.answer("/api/core/today/due-soon", """
        {"timezone":"America/New_York","fromDate":"2026-10-18","throughDate":"2027-01-15","nextOffset":null,"entries":[
        \(entry(1, "2026-10-16", "null")),\(entry(2, "2026-10-18", #""owed""#)),\(entry(3, "2026-10-18", "null")),
        \(entry(4, "2026-10-19", "null"))]}
        """)
        t.calendar()
        await t.model.due.refresh()
        await t.model.events.refresh()
        #expect(t.model.dueItems(Date()) { $0 < 0 }.map(\.id) == [1])
        #expect(t.model.dueItems(Date()) { $0 == 0 }.map(\.id) == [3])
        #expect(t.model.dueItems(Date()) { $0 == 1 }.map(\.id) == [4])
    }

    private func due(_ day: String?) {
        let entry = day.map {
            #"{"id":1,"entity":{"id":"e","kind":"personal","name":"Me","tag":"me"},"action":"A","party":null,"dueAt":"\#($0)","direction":null,"source":{"documentId":"d","span":{"start":0,"end":1}}}"#
        } ?? ""
        server.answer("/api/core/today/due-soon", """
        {"timezone":"America/New_York","fromDate":"2026-10-18","throughDate":"2027-01-15","nextOffset":null,"entries":[\(entry)]}
        """)
    }

    @Test("a day is clear only when nothing is late or due by tomorrow, and all of it is known", arguments: [
        (nil, true), ("2026-10-20", true), ("2026-10-19", false), ("2026-10-18", false), ("2026-10-15", false),
    ] as [(String?, Bool)])
    func clear(day: String?, isClear: Bool) async throws {
        let t = try Self()
        t.calendar()
        t.due(day)
        await t.model.events.refresh()
        #expect(!t.model.isClear(Date(), waits: 0))
        await t.model.due.refresh()
        #expect(t.model.isClear(Date(), waits: 0) == isClear)
        #expect(!t.model.isClear(Date(), waits: 1))
        #expect(!t.model.isClear(Date(), waits: nil))
    }

    @Test("one note speaks for every read that failed, and one refresh makes them all again")
    func trouble() async throws {
        let t = try Self()
        let paths = ["/api/core/today/events", "/api/core/today/due-soon", "/api/gate/connector-settings",
                     "/api/gate/audit", "/api/gate/executions/not-run"]
        func answerAll() {
            t.calendar()
            t.due(nil)
            t.server.answer("/api/gate/connector-settings", #"{"connectors":[]}"#)
            t.server.answer("/api/gate/audit", #"{"entries":[],"nextBefore":null}"#)
            t.server.answer("/api/gate/executions/not-run", #"{"items":[]}"#)
        }
        answerAll()
        await t.model.refresh()
        #expect(t.model.trouble(waiting: nil) == nil)
        #expect(t.model.answers == 6)
        let readAt = try #require(t.model.due.readAt)

        t.server.answer("/api/core/today/due-soon", "{}", status: 503)
        await t.model.refresh()
        #expect(t.model.trouble(waiting: nil)?.text
            == "What is due could not be loaded. That part is from \(DayWords.clock(readAt, t.model.zone)).")
        #expect(t.model.trouble(waiting: .offline)?.text
            == "Can't reach your Mac. This is from \(DayWords.clock(readAt, t.model.zone)).")
        #expect(t.model.trouble(waiting: .offline)?.help != nil)

        for path in paths { t.server.answer(path, "{}", status: 503) }
        await t.model.refresh()
        #expect(t.model.trouble(waiting: nil)?.text.hasPrefix("Some of your day could not be loaded.") == true)
        answerAll()
        await t.model.refresh()
        #expect(t.model.trouble(waiting: nil) == nil)
    }

    @Test("a day that is over is read again once")
    func newDay() async throws {
        let t = try Self()
        t.calendar()
        await t.model.events.refresh()
        let reads = { t.server.asked.filter { $0 == "GET /api/core/today/events" }.count }
        let midnight = try #require(ISODate.parse("2026-10-19T04:00:00Z"))
        t.model.tick(midnight.addingTimeInterval(-60))
        t.model.tick(midnight)
        #expect(await waitUntil { reads() == 2 })
        #expect(await waitUntil { !t.model.events.isLoading })
        t.model.tick(midnight.addingTimeInterval(60))
        #expect(!t.model.events.isLoading)
        #expect(reads() == 2)
    }

    @Test("a line of the brief opens the card core names, and says when nothing is left to confirm")
    func confirmation() async throws {
        let t = try Self()
        #expect(await t.model.openConfirmation(7) == nil)
        #expect(t.model.confirmations[7] == .nothingLeft)
        t.server.answer("/api/core/extractions/confirm-card", #"{"intentId":"i-1","field":"amount","created":true,"queueHref":"/?open=waiting&intent=i-1"}"#)
        #expect(await t.model.openConfirmation(7) == "i-1")
        #expect(t.model.confirmations[7] == nil)
        t.server.answer("/api/core/extractions/confirm-card", "{}", status: 503)
        #expect(await t.model.openConfirmation(7) == nil)
        #expect(t.model.confirmations[7] == .failed)
    }
}
