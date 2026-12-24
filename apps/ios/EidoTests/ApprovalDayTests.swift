import Foundation
import Testing

@testable import Eido

struct ApprovalDayTests {
    private let clock = ApprovalFixture.clock

    private func date(_ text: String) throws -> Date { try #require(ISODate.parse(text)) }

    /// 10 to 11 AM in New York on January 7.
    private func proposed(changes: String? = nil) throws -> ApprovalEvent {
        ApprovalEvent(
            title: "Lease review", start: try date("2027-01-07T15:00:00Z"), end: try date("2027-01-07T16:00:00Z"),
            guests: [], changes: changes)
    }

    private func other(_ title: String, _ start: String, _ end: String, allDay: Bool = false, id: String = "") -> ApprovalReads.DayEvent {
        ApprovalReads.DayEvent(id: id.isEmpty ? title : id, title: title, start: start, end: end, allDay: allDay)
    }

    @Test("an overlap is counted in minutes and named")
    func overlap() throws {
        let day = ApprovalDay(event: try proposed(), around: [
            other("Climbing", "2027-01-07T15:30:00Z", "2027-01-07T17:00:00Z"),
            other("Breakfast", "2027-01-07T13:30:00Z", "2027-01-07T14:15:00Z"),
            other("Next door", "2027-01-07T16:00:00Z", "2027-01-07T16:30:00Z"),
        ], clock: clock)
        #expect(day.overlaps == ["30 min overlap with Climbing"])
        #expect(day.day == "Thu, Jan 7, 2027")
        let climbing = try #require(day.blocks.first { $0.title == "Climbing" })
        let half = DateInterval(start: try date("2027-01-07T15:30:00Z"), duration: 1800)
        #expect(climbing.shared == half)
        #expect(climbing.lane == 1)
        #expect(day.blocks.first?.isProposed == true)
        #expect(day.blocks.first?.lane == 0)
    }

    @Test("with no other event it draws the event alone and says nothing about free time")
    func alone() throws {
        let day = ApprovalDay(event: try proposed(), around: [], clock: clock)
        #expect(day.overlaps.isEmpty)
        #expect(day.blocks.count == 1)
        #expect(day.blocks.first?.lanes == 1)
        let hourBefore = try date("2027-01-07T14:00:00Z")
        let hourAfter = try date("2027-01-07T17:00:00Z")
        #expect(day.start == hourBefore)
        #expect(day.end == hourAfter)
    }

    @Test("events that touch share the width only while they overlap")
    func lanes() throws {
        let day = ApprovalDay(event: try proposed(), around: [
            other("A", "2027-01-07T15:15:00Z", "2027-01-07T15:30:00Z"),
            other("B", "2027-01-07T15:30:00Z", "2027-01-07T15:45:00Z"),
            other("C", "2027-01-07T16:15:00Z", "2027-01-07T16:45:00Z"),
        ], clock: clock)
        let lanes = Dictionary(uniqueKeysWithValues: day.blocks.map { ($0.title, [$0.lane, $0.lanes]) })
        #expect(lanes == ["Lease review": [0, 2], "A": [1, 2], "B": [1, 2], "C": [0, 1]])
        #expect(!day.isCrowded)
    }

    @Test("four at once are too many to draw side by side")
    func crowded() throws {
        let busy = ["A", "B", "C"].map { other($0, "2027-01-07T15:00:00Z", "2027-01-07T16:00:00Z") }
        let day = ApprovalDay(event: try proposed(), around: busy, clock: clock)
        #expect(day.isCrowded)
    }

    @Test("the event being changed is said as it is now, and does not overlap itself")
    func change() throws {
        let day = ApprovalDay(event: try proposed(changes: "ev-1"), around: [
            other("Lease review", "2027-01-07T15:30:00Z", "2027-01-07T16:30:00Z", id: "ev-1"),
        ], clock: clock)
        #expect(day.overlaps.isEmpty)
        #expect(day.blocks.count == 1)
        #expect(day.now?.replacingOccurrences(of: "\u{202F}", with: " ") == "Lease review, 10:30 AM to 11:30 AM")
    }

    @Test("an all-day event is named and never counted as an overlap")
    func allDay() throws {
        let day = ApprovalDay(event: try proposed(), around: [
            other("Holiday", "2027-01-07T05:00:00Z", "2027-01-08T05:00:00Z", allDay: true),
        ], clock: clock)
        #expect(day.allDay == ["Holiday"])
        #expect(day.overlaps.isEmpty)
    }

    @Test("an event past midnight is drawn to the end of its day")
    func pastMidnight() throws {
        let event = ApprovalEvent(
            title: "Crossing", start: try date("2027-01-08T03:00:00Z"), end: try date("2027-01-08T09:00:00Z"),
            guests: nil, changes: nil)
        let day = ApprovalDay(event: event, around: [], clock: clock)
        #expect(day.day == "Thu, Jan 7, 2027")
        let midnight = try date("2027-01-08T05:00:00Z")
        #expect(day.end == midnight)
        #expect(day.blocks.first?.end == midnight)
    }

    @Test("lengths read as hours and minutes", arguments: [(1800.0, "30 min"), (3600.0, "1 h"), (5400.0, "1 h 30 min")])
    func lengths(seconds: Double, text: String) {
        #expect(ApprovalDay.length(seconds) == text)
    }

    @Test("the day asked for is the one the event falls on here, and another day's answer is not drawn")
    func reads() async throws {
        let transport = FakeTransport { request in
            let asked = URLComponents(url: request.url ?? URL(filePath: "/"), resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(request.url?.path == "/api/core/today/events")
            #expect(asked.first { $0.name == "timezone" }?.value == "America/New_York")
            #expect(asked.first { $0.name == "day" }?.value == "2027-01-07")
            return (200, Data(#"{"timezone":"America/New_York","date":"2027-01-06","appleCalendarAvailable":true,"events":[]}"#.utf8))
        }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let core = CoreClient(api: APIClient(origin: origin, transport: transport))
        // 11 PM in New York is the next day in UTC.
        let day = clock.dayKey(try date("2027-01-08T04:00:00Z"))
        let events = try await ApprovalReads.events(on: day, timeZone: clock.timeZone, core: core)
        #expect(events == nil)
        #expect(transport.requests.count == 1)
    }
}

struct ApprovalReadsTests {
    private static let sha = String(repeating: "cd", count: 32)

    private func core(_ status: Int, _ body: String) throws -> CoreClient {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        return CoreClient(api: APIClient(origin: origin, transport: FakeTransport { _ in (status, Data(body.utf8)) }))
    }

    private static func message(_ id: String, _ text: String) -> String {
        #"{"documentId":"\#(id)","fromOwner":false,"sender":{"name":"Ada","address":"ada@example.com"},"to":[],"cc":[],"date":null,"text":"\#(text)","textCut":true,"unread":null,"attachments":[{"documentId":null,"name":"plan.pdf","mime":null}],"signals":[{"kind":"spf_fail"}]}"#
    }

    @Test("the original is the very message the proposal names, with its attachments and warnings")
    func original() async throws {
        let body = #"{"kind":"mail","subject":"Plan","account":null,"total":2,"messages":[\#(Self.message("other", "older")),\#(Self.message(Self.sha, "the one"))]}"#
        let found = try await ApprovalReads.original(Self.sha, core: try core(200, body))
        #expect(found.text == "the one")
        #expect(found.sender == "Ada <ada@example.com>")
        #expect(found.attachments == ["plan.pdf"])
        #expect(found.isCut)
        #expect(found.signs == ["spf_fail"])
    }

    @Test("a thread that does not hold the message is not shown in its place")
    func anotherThread() async throws {
        let body = #"{"kind":"mail","subject":"Plan","account":null,"total":2,"messages":[\#(Self.message("other", "older"))]}"#
        let core = try core(200, body)
        await #expect(throws: APIError.invalidResponse) { try await ApprovalReads.original(Self.sha, core: core) }
    }

    @Test("names that can't be read leave the approval without names, not without its values")
    func noNames() async throws {
        let content = try #require(try ApprovalFixture.content("things.complete_todo", args: #"{"id":"td-1"}"#))
        let names = await ApprovalReads.names(for: [content], core: try core(503, "{}"))
        #expect(names == ApprovalNames())
        let field = try #require(content.fields.first)
        #expect(names.name(of: field) == nil)
        #expect(field.value == "td-1")
    }

    @Test("a to-do is named by the id in the proposal")
    func names() async throws {
        let todo = try #require(try ApprovalFixture.content("things.complete_todo", args: #"{"id":"td-1"}"#))
        let todos = await ApprovalReads.names(
            for: [todo], core: try core(200, #"{"todos":[{"id":"td-1","title":"Order rope","status":"completed"}]}"#))
        let field = try #require(todo.fields.first)
        #expect(todos.name(of: field) == "Order rope")
        #expect(todos.todos["td-1"]?.settled == "Already completed in Things")
    }
}
