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

    /// An event from `start` to `end` with no guests.
    private func event(_ start: String, _ end: String) throws -> ApprovalEvent {
        ApprovalEvent(title: "Crossing", start: try date(start), end: try date(end), guests: nil, changes: nil)
    }

    /// Without the narrow space that iOS writes before AM and PM.
    private func plain(_ text: String?) -> String? { text?.replacingOccurrences(of: "\u{202F}", with: " ") }

    @Test("an event over several days says its days in its block and aloud", arguments: [
        ("2027-01-07T15:00:00Z", "2027-01-09T20:00:00Z", "Thu, Jan 7, 10:00 AM to Sat, Jan 9, 3:00 PM"),
        ("2027-01-08T03:00:00Z", "2027-01-08T09:00:00Z", "Thu, Jan 7, 10:00 PM to Fri, Jan 8, 4:00 AM"),
        ("2027-12-31T15:00:00Z", "2028-01-01T20:00:00Z", "Fri, Dec 31, 2027, 10:00 AM to Sat, Jan 1, 2028, 3:00 PM"),
        // It ends at midnight, so it is on one day.
        ("2027-01-08T03:00:00Z", "2027-01-08T05:00:00Z", "10:00 PM to 12:00 AM"),
    ])
    @MainActor  // The view that says them is.
    func severalDays(start: String, end: String, times: String) throws {
        let day = ApprovalDay(event: try event(start, end), around: [], clock: clock)
        #expect(plain(day.blocks.first?.times) == times)
        #expect(plain(ApprovalDayList.spoken(day, state: .waiting))?.hasSuffix("Crossing, \(times)") == true)
    }

    @Test("a block too short to say its days in is listed instead", arguments: [
        ("2027-01-08T04:30:00Z", "2027-01-08T09:00:00Z", true), ("2027-01-08T03:00:00Z", "2027-01-08T09:00:00Z", false),
        ("2027-01-08T04:30:00Z", "2027-01-08T05:00:00Z", false),
    ])
    func hiddenDays(start: String, end: String, hides: Bool) throws {
        #expect(ApprovalDay(event: try event(start, end), around: [], clock: clock).hidesDays == hides)
    }

    /// Core, answering each day it is asked for with `more`, which holds a `timezone`.
    private func core(_ transport: FakeTransport) throws -> CoreClient {
        CoreClient(api: APIClient(
            origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), transport: transport))
    }

    private static func asked(_ request: URLRequest, _ name: String) -> String? {
        let parts = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        return parts?.queryItems?.first { $0.name == name }?.value
    }

    private func answering(_ more: String) -> FakeTransport {
        FakeTransport { request in
            (200, Data(#"{"date":"\#(Self.asked(request, "day") ?? "")",\#(more)}"#.utf8))
        }
    }

    @Test("the day asked for is the one the event falls on here, and another day's answer is not drawn")
    func reads() async throws {
        let transport = FakeTransport { request in
            #expect(request.url?.path == "/api/core/today/events")
            #expect(Self.asked(request, "timezone") == "America/New_York")
            #expect(Self.asked(request, "day") == "2027-01-07")
            return (200, Data(#"{"timezone":"America/New_York","date":"2027-01-06","appleCalendarAvailable":true,"events":[]}"#.utf8))
        }
        // 11 PM in New York is the next day in UTC. It ends at midnight, so it is on one day only.
        let late = try event("2027-01-08T04:00:00Z", "2027-01-08T05:00:00Z")
        let events = try await ApprovalReads.events(around: late, clock: clock, core: try core(transport))
        #expect(events == nil)
        #expect(transport.requests.count == 1)
    }

    @Test("an answer for a zone with other hours is not taken for the day here", arguments: [
        ("UTC", false), ("Pacific/Honolulu", false), ("Not/AZone", false), ("America/Toronto", true),
    ])
    func otherZone(zone: String, isKnown: Bool) async throws {
        let transport = answering(#""timezone":"\#(zone)","appleCalendarAvailable":true,"events":[]"#)
        let events = try await ApprovalReads.events(around: try proposed(), clock: clock, core: try core(transport))
        #expect((events != nil) == isKnown)
        #expect(events?.caution == nil)
    }

    @Test("a day the Mac could not read in full says why it may be incomplete", arguments: [
        ("not_synced", "eido has not read all of that day from Apple Calendar, so something may be missing."),
        ("degraded", "The rest is Apple Calendar as last read. It can't be read right now."),
    ])
    func cautions(cause: String, words: String) async throws {
        let transport = answering(
            #""timezone":"America/New_York","appleCalendarAvailable":false,"unavailableCause":"\#(cause)","events":[]"#)
        let events = try await ApprovalReads.events(around: try proposed(), clock: clock, core: try core(transport))
        #expect(events?.caution == words)
    }

    @Test("an event past midnight is checked against each of its days, up to three")
    func laterDays() async throws {
        let overnight = #"{"id":"n","title":"Night shift","start":"2027-01-08T04:30:00Z","end":"2027-01-08T06:00:00Z","allDay":false}"#
        let transport = answering(#""timezone":"America/New_York","appleCalendarAvailable":true,"events":[\#(overnight)]"#)
        // 10 PM on Thursday to 4 AM on Friday.
        let crossing = try event("2027-01-08T03:00:00Z", "2027-01-08T09:00:00Z")
        let found = try await ApprovalReads.events(around: crossing, clock: clock, core: try core(transport))
        #expect(transport.requests.map { Self.asked($0, "day") } == ["2027-01-07", "2027-01-08"])
        // It is in both answers and counts once.
        #expect(found?.events.map(\.title) == ["Night shift"])
        #expect(ApprovalDay.checked(crossing, clock: clock) == "Checked on each of its 2 days. The first is drawn.")

        let week = try event("2027-01-07T15:00:00Z", "2027-01-12T15:00:00Z")
        #expect(ApprovalDay.days(of: week, clock: clock).keys == ["2027-01-07", "2027-01-08", "2027-01-09"])
        #expect(ApprovalDay.checked(week, clock: clock) == "Checked only on its first 3 days. The first is drawn.")
        #expect(ApprovalDay.checked(try proposed(), clock: clock) == nil)
    }

    @Test("an overlap on a later day is named with its day and not drawn on the first")
    func laterOverlap() throws {
        let day = ApprovalDay(event: try event("2027-01-08T03:00:00Z", "2027-01-08T09:00:00Z"), around: [
            other("Early run", "2027-01-08T08:30:00Z", "2027-01-08T10:00:00Z"),
            other("Holiday", "2027-01-08T05:00:00Z", "2027-01-09T05:00:00Z", allDay: true),
        ], clock: clock)
        #expect(day.overlaps == ["30 min overlap with Early run on Fri, Jan 8, 2027"])
        #expect(day.allDay == ["Holiday on Fri, Jan 8, 2027"])
        #expect(day.blocks.map(\.title) == ["Crossing"])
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
        let names = await ApprovalReads.names(for: [content], documentIds: [], core: try core(503, "{}"))
        #expect(names == ApprovalNames())
        let field = try #require(content.fields.first)
        #expect(names.name(of: field) == nil)
        #expect(field.value == "td-1")
    }

    @Test("emails are named by their message id, from what the proposal was made from")
    func mail() async throws {
        let list = #"""
        {"documents":[{"sha256":"\#(Self.sha)","name":"Plan\nB","sourceRef":"m-1","mime":"message/rfc822"},
        {"sha256":"d2","name":"m-2","sourceRef":"m-2","mime":"application/pdf"},
        {"sha256":"d3","name":"Other","sourceRef":"m-3","mime":"message/rfc822"}]}
        """#
        let thread = #"{"subject":"Plan","messages":[\#(Self.message(Self.sha, "x"))]}"#
        let transport = FakeTransport { request in
            (200, Data((request.url?.lastPathComponent == "thread" ? thread : list).utf8))
        }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let core = CoreClient(api: APIClient(origin: origin, transport: transport))
        let content = try #require(try ApprovalFixture.content("email.trash", args: #"{"messageIds":["m-1","m-2"]}"#))
        let names = await ApprovalReads.names(for: [content], documentIds: [Self.sha, "d2", "d3"], core: core)
        #expect(names.mail == ["m-1": ApprovalReads.Mail(subject: "Plan[U+000A]B", sender: "Ada <ada@example.com>")])
        // The ids are what is approved, so they stay whatever they are called.
        #expect(content.fields.first { $0.id == "messageIds" }?.lines == ["m-1", "m-2"])
        // The third was not asked about, so its conversation is not read.
        #expect(transport.requests.filter { $0.url?.lastPathComponent == "thread" }.count == 1)
    }

    @Test("a to-do is named by the id in the proposal")
    func names() async throws {
        let todo = try #require(try ApprovalFixture.content("things.complete_todo", args: #"{"id":"td-1"}"#))
        let todos = await ApprovalReads.names(
            for: [todo], documentIds: [], core: try core(200, #"{"todos":[{"id":"td-1","title":"Order rope","status":"completed"}]}"#))
        let field = try #require(todo.fields.first)
        #expect(todos.name(of: field) == "Order rope")
        #expect(todos.todos["td-1"]?.settled == "Already completed in Things")
    }
}
