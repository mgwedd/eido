import Foundation
import Testing

@testable import Eido

private let dayLocale = Locale(identifier: "en_US")

private func dayDecode<Value: Decodable>(_ json: String) throws -> Value {
    try JSONDecoder().decode(Value.self, from: Data(json.utf8))
}

private func dayDate(_ iso: String) throws -> Date { try #require(ISODate.parse(iso)) }

struct DueDayTests {
    @Test("only a real day written as core writes it is a day", arguments: [
        "2026-02-30", "2026-2-03", "20261018", "2026-10-18T00:00:00Z", "", "+026-10-18",
    ])
    func refuses(text: String) { #expect(DueDay(text) == nil) }

    @Test("days are counted on the calendar, across a clock change and a leap day")
    func distance() throws {
        let start = try #require(DueDay("2026-10-31"))
        let later = try #require(DueDay("2026-11-02"))
        let earlier = try #require(DueDay("2026-10-30"))
        #expect(start.days(to: later) == 2)
        #expect(start.days(to: earlier) == -1)
        let leap = try #require(DueDay("2028-02-28"))
        #expect(leap.adding(days: 2) == DueDay("2028-03-01"))
    }

    @Test("the same instant is another day in another zone")
    func zones() throws {
        let instant = try dayDate("2026-10-18T03:00:00Z")
        let york = try #require(TimeZone(identifier: "America/New_York"))
        let tokyo = try #require(TimeZone(identifier: "Asia/Tokyo"))
        #expect(DueDay(instant, in: york) == DueDay("2026-10-17"))
        #expect(DueDay(instant, in: tokyo) == DueDay("2026-10-18"))
    }

    @Test("a day in another year is written with it")
    func words() throws {
        let today = try #require(DueDay("2026-12-30"))
        #expect(DueDay("2026-12-31")?.text(today: today, locale: dayLocale) == "Dec 31")
        #expect(DueDay("2027-01-02")?.text(today: today, locale: dayLocale) == "Jan 2, 2027")
        #expect(DueDay("2026-12-24")?.title(locale: dayLocale) == "Thursday, December 24")
    }

    @Test("when something is due", arguments: [
        ("2026-10-15", "3 days late"), ("2026-10-17", "1 day late"), ("2026-10-18", "due today"),
        ("2026-10-19", "due tomorrow"), ("2026-10-23", "due Oct 23, in 5 days"), ("2026-12-25", "due Dec 25"),
    ])
    func due(day: String, words: String) throws {
        let today = try #require(DueDay("2026-10-18"))
        #expect(DayWords.due(DueDay(day), today: today, locale: dayLocale) == words)
    }

    @Test("cents become money without losing one, in the currency and the language's way", arguments: [
        (18600, "USD", "en_US", "$186.00"), (1, "USD", "en_US", "$0.01"),
        // More cents than a Double can count one by one.
        (9_007_199_254_740_993, "USD", "en_US", "$90,071,992,547,409.93"),
        (123_456, "EUR", "de_DE", "1.234,56\u{A0}\u{20AC}"),
    ])
    func money(cents: Int, currency: String, locale: String, text: String) {
        #expect(DueMoney.text(cents: cents, currency: currency, locale: Locale(identifier: locale)) == text)
    }
}

struct DayEventsTests {
    private func body(_ fields: String, events: String = "[]") throws -> DayEvents {
        try DayEvents(try dayDecode(#"{"timezone":"America/New_York","date":"2026-10-18",\#(fields),"events":\#(events)}"#))
    }

    @Test("each cause has its own reason, and one a newer server adds still says it can't be read", arguments: [
        ("access_refused", "Allow calendar access"), ("degraded", "not answering right now"),
        ("open", "stopped reading it for now"), ("something_new", "not answering right now"),
    ])
    func unavailable(cause: String, words: String) throws {
        let events = try body(#""appleCalendarAvailable":false,"unavailableCause":"\#(cause)""#)
        let reason = try #require(events.unavailable)
        #expect(reason.contains(words))
    }

    @Test("a zone or a time that can't be read fails the read instead of showing a wrong day")
    func unreadable() {
        #expect(throws: APIError.invalidResponse) {
            try DayEvents(try dayDecode(
                #"{"timezone":"Moon/Base","date":"2026-10-18","appleCalendarAvailable":true,"events":[]}"#))
        }
        #expect(throws: APIError.invalidResponse) {
            try body(
                #""appleCalendarAvailable":true"#,
                events: #"[{"id":"a","title":"A","start":"soon","end":"2026-10-18T15:00:00Z","allDay":false}]"#)
        }
    }

    @Test("the same event in two calendars is two rows")
    func copies() throws {
        let one = #"{"id":"a","title":"A","start":"2026-10-18T14:00:00Z","end":"2026-10-18T15:00:00Z","allDay":false}"#
        let events = try body(#""appleCalendarAvailable":true"#, events: "[\(one),\(one)]").events
        #expect(events.count == 2)
        #expect(events.first?.id != events.last?.id)
    }

    @Test("a proposed event is on the days it would fall on, under the approval it waits for", arguments: [
        ("2026-10-18T14:00:00Z", "2026-10-18T15:00:00Z", false, true),
        // 11 PM the evening before in New York, and until midnight only.
        ("2026-10-18T03:00:00Z", "2026-10-18T04:00:00Z", false, false),
        ("2026-10-18T03:00:00Z", "2026-10-18T04:30:00Z", false, true),
        ("2026-10-18T00:00:00Z", "2026-10-19T00:00:00Z", true, true),
        // The last day of an all-day event is not part of it.
        ("2026-10-17T00:00:00Z", "2026-10-18T00:00:00Z", true, false),
        ("2026-10-16T00:00:00Z", "2026-10-21T00:00:00Z", true, true),
        ("soon", "2026-10-18T15:00:00Z", false, false),
    ])
    func proposed(start: String, end: String, allDay: Bool, isShown: Bool) throws {
        let day = try body(#""appleCalendarAvailable":true"#)
        let found = day.proposed([
            WaitingQueueTests.item("mail"),
            WaitingQueueTests.item(
                "i-1", kind: "apple.event_create", title: "Haul out",
                event: WaitingItem.Event(start: start, end: end, allDay: allDay)),
        ])
        #expect(found.map(\.intentId) == (isShown ? ["i-1"] : []))
        #expect(found.allSatisfy { $0.isProposed && $0.isAllDay == allDay && $0.name == "Haul out" })
    }

    @Test("the time shown is the owner's, and this iPhone's when core knows no zone")
    func zone() throws {
        let tokyo = try #require(TimeZone(identifier: "Asia/Tokyo"))
        let york = try #require(TimeZone(identifier: "America/New_York"))
        let unknown = try #require(TimeZone(identifier: "Etc/UTC"))
        #expect(OwnerZone.shown(york, device: tokyo) == york)
        #expect(OwnerZone.shown(unknown, device: tokyo) == tokyo)
    }
}

struct DayWordsTests {
    private let zone: TimeZone
    private let day: DateInterval

    private init() throws {
        zone = try #require(TimeZone(identifier: "America/New_York"))
        day = try #require(DueDay("2026-10-18")?.interval(in: zone))
    }

    private func event(_ from: Double, _ to: Double) -> DayEvent {
        DayEvent(
            id: "e", title: "Boiler visit", start: day.start.addingTimeInterval(from * 3600),
            end: day.start.addingTimeInterval(to * 3600), isAllDay: false)
    }

    private func time(_ event: DayEvent, at hour: Double) -> String {
        DayWords.time(event, in: day, now: day.start.addingTimeInterval(hour * 3600), zone: zone, locale: dayLocale)
    }

    private func range(_ event: DayEvent) -> String {
        DayWords.range(event, in: day, zone: zone, locale: dayLocale)
    }

    @Test("beside an event stands when it begins, and until when while it is going on")
    func times() throws {
        let t = try Self()
        #expect(t.time(t.event(11.5, 12.5), at: 9) == "11:30\u{202F}AM")
        #expect(t.time(t.event(11.5, 12.5), at: 12) == "until 12:30\u{202F}PM")
        #expect(t.time(t.event(11.5, 12.5), at: 13) == "11:30\u{202F}AM")
        #expect(t.time(t.event(-2, 1), at: 9) == "until 1:00\u{202F}AM")
        #expect(t.time(t.event(22, 26), at: 23) == "until tomorrow")
        #expect(t.time(t.event(22, 80), at: 23) == "until Oct 21")
        #expect(t.time(t.event(-5, 50), at: 9) == "All day")
    }

    @Test("the whole time says where it leaves the day")
    func ranges() throws {
        let t = try Self()
        #expect(t.range(t.event(11, 12)) == "11:00\u{202F}AM to 12:00\u{202F}PM")
        #expect(t.range(t.event(11, 11)) == "11:00\u{202F}AM")
        #expect(t.range(t.event(22, 26)) == "10:00\u{202F}PM until tomorrow")
        // Midnight is the end of this day, not the next one.
        #expect(t.range(t.event(22, 24)) == "10:00\u{202F}PM to 12:00\u{202F}AM")
    }

    @Test("a row says one time: the whole of it at full size, else what is next")
    func oneTime() throws {
        let t = try Self()
        func shown(whole: Bool) -> String {
            DayWords.shown(
                t.event(11, 12), whole: whole, in: t.day, now: t.day.start.addingTimeInterval(9 * 3600), zone: t.zone,
                locale: dayLocale)
        }
        #expect(shown(whole: true) == "11:00\u{202F}AM to 12:00\u{202F}PM")
        #expect(shown(whole: false) == "11:00\u{202F}AM")
    }

    @Test("an event reads as one sentence, with what it overlaps in words")
    func spoken() throws {
        let t = try Self()
        let row = DayLayout.Row(event: t.event(11, 12), bars: [], overlaps: ["Call", "Parcel"])
        func said(_ hour: Double) -> String {
            DayWords.spoken(
                row, in: t.day, now: t.day.start.addingTimeInterval(hour * 3600), zone: t.zone, locale: dayLocale)
        }
        #expect(said(9) == "Boiler visit, 11:00\u{202F}AM to 12:00\u{202F}PM, overlaps with Call and Parcel")
        #expect(said(11.5).contains("going on now"))
        #expect(said(12) == "Boiler visit, 11:00\u{202F}AM to 12:00\u{202F}PM, over, overlaps with Call and Parcel")
    }

    @Test("a proposed event is never going on or over, and says that it waits")
    func proposedWords() throws {
        let t = try Self()
        var event = t.event(11, 12)
        event.intentId = "i-1"
        let row = DayLayout.Row(event: event, bars: [], overlaps: [])
        for hour in [9, 11.5, 13] {
            #expect(t.time(event, at: hour) == "11:00\u{202F}AM")
            #expect(DayWords.spoken(
                row, in: t.day, now: t.day.start.addingTimeInterval(hour * 3600), zone: t.zone, locale: dayLocale)
                == "Boiler visit, 11:00\u{202F}AM to 12:00\u{202F}PM, proposed, waits for you")
        }
    }

    @Test("a change whose outcome is not known is not said to have failed")
    func notRun() {
        let failed = DayNotRun(outcome: "failed", code: "upstream_error", at: "2026-10-18T10:00:00Z")
        let unknown = DayNotRun(outcome: "unknown", code: "outcome_unknown", at: "2026-10-18T10:00:00Z")
        #expect(DayWords.notRun([]) == nil)
        #expect(DayWords.notRun([failed]) == "1 didn't go through")
        #expect(DayWords.notRun([unknown, unknown]) == "2 may not have gone through")
        #expect(DayWords.notRun([failed, unknown]) == "2 didn't go through")
    }

    @Test("a change asks for the owner for a week, or until they say what became of it")
    func needsOwner() throws {
        let now = try dayDate("2026-10-18T10:00:00Z")
        func item(_ outcome: String, _ code: String, _ at: String) -> DayNotRun {
            DayNotRun(outcome: outcome, code: code, at: at)
        }
        #expect(item("failed", "x", "2026-10-12T10:00:00Z").needsOwner(at: now))
        #expect(!item("failed", "x", "2026-10-11T09:00:00Z").needsOwner(at: now))
        #expect(item("unknown", "outcome_unknown", "2026-09-01T10:00:00Z").needsOwner(at: now))
        #expect(!item("unknown", "changed_during_execution", "2026-09-01T10:00:00Z").needsOwner(at: now))
    }

    @Test("when the Mac can't be reached that is the one thing said; else each read is named")
    func problems() {
        #expect(DayWords.problem([(what: "The calendar", problem: nil)]) == nil)
        #expect(DayWords.problem([(what: "The calendar", problem: .offline), (what: "What is due", problem: .failed)])
            == "Can't reach your Mac.")
        #expect(DayWords.problem([(what: "The calendar", problem: nil), (what: "What is due", problem: .failed)])
            == "What is due could not be loaded.")
        let two: [(what: String, problem: LoadProblem?)] = [
            (what: "The calendar", problem: .failed), (what: "What is due", problem: .failed),
        ]
        #expect(DayWords.problem(two, locale: dayLocale) == "The calendar and what is due could not be loaded.")
        #expect(DayWords.problem(two + [(what: "The morning brief", problem: .failed)], locale: dayLocale)
            == "Some of your day could not be loaded.")
    }
}

struct DayConnectionTests {
    private func connection(_ fields: String) throws -> DayConnection {
        try dayDecode(#"{"name":"gmail",\#(fields)}"#)
    }

    @Test("a connection has stopped when it is off, signed out or not answering", arguments: [
        (#""enabled":true,"health":"healthy""#, nil),
        // It backs off and tries again by itself.
        (#""enabled":true,"health":"degraded""#, nil),
        (#""enabled":true,"health":"open""#, "It is not answering"),
        (#""enabled":false,"health":"open","lastError":"auth_failed""#, "Its access was refused"),
        (#""enabled":false,"health":"healthy","drift":{"added":["send"],"removed":[]}"#, "What it can do changed"),
        (#""enabled":true,"health":"healthy","unavailable":"session_unavailable""#, "Your Mac is signed out"),
        // Never set up, or its sign-in was removed: a choice, not a problem.
        (#""enabled":false,"health":"open","credentialStored":false"#, nil),
    ] as [(String, String?)])
    func stopped(fields: String, why: String?) throws {
        #expect(try connection(fields).stopped == why)
    }

    @Test("one or two are named, more are counted")
    func words() throws {
        let gmail = try connection(#""enabled":true,"health":"open""#)
        let mail: DayConnection = try dayDecode(#"{"name":"proton-mail","enabled":true,"health":"open"}"#)
        #expect(DayWords.stopped([gmail], locale: dayLocale) == "Gmail stopped")
        #expect(DayWords.stopped([gmail, mail], locale: dayLocale) == "Gmail and Proton Mail stopped")
        #expect(DayWords.stopped([gmail, mail, gmail], locale: dayLocale) == "3 connections stopped")
    }
}

struct DayBriefTests {
    private func line(_ json: String) throws -> BriefLine { try dayDecode(json) }

    private static let sha = "3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b"

    @Test("a line leads to its bill, the replies, the list, or the card that confirms it")
    func targets() throws {
        #expect(try MorningBrief.target(line(
            #"{"kind":"due","text":"Rent","ledger":{"type":"obligation","id":"41"}}"#)) == .bill("41"))
        #expect(try MorningBrief.target(line(
            #"{"kind":"needs-you","text":"Ada","reply":true,"ledger":{"type":"obligation","id":"42"}}"#)) == .replies)
        #expect(try MorningBrief.target(line(
            #"{"kind":"more","text":"3 more","count":3,"ledger":{"type":"replies"}}"#)) == .replies)
        #expect(try MorningBrief.target(line(
            #"{"kind":"more","text":"3 more","count":3,"ledger":{"type":"ledger"}}"#)) == .bills)
        #expect(try MorningBrief.target(line(
            #"{"kind":"deferred","text":"Check","ledger":{"type":"extraction","id":"7"}}"#)) == .confirm(7))
        #expect(try MorningBrief.target(line(
            #"{"kind":"deferred","text":"Check","ledger":{"type":"extraction","id":"x7"}}"#)) == nil)
    }

    @Test("a line with nothing to check it against is left out, and what can wait stands apart")
    func shown() throws {
        let brief: MorningBrief = try dayDecode("""
        {"date":"2026-10-18","generatedAt":"2026-10-18T11:02:00Z","coverageLine":"Read 4 of 4","lines":[
        {"kind":"due","text":"sourced","ledger":{"type":"obligation","id":"1"},
         "source":{"documentId":"\(Self.sha)","span":{"start":0,"end":4}}},
        {"kind":"due","text":"unsourced","ledger":{"type":"obligation","id":"2"}},
        {"kind":"more","text":"2 more","count":2,"ledger":{"type":"ledger"}},
        {"kind":"deferred","text":"later","ledger":{"type":"extraction","id":"7"}},
        {"kind":"deferred","text":"nothing to open","ledger":{"type":"extraction","id":"?"}},
        {"kind":"more","text":"1 more later","count":1,"deferred":true,"ledger":{"type":"ledger"}}]}
        """)
        #expect(brief.mainLines.map(\.text) == ["sourced", "2 more"])
        #expect(brief.laterLines.map(\.text) == ["later", "1 more later"])
    }

    @Test("a brief from an earlier day says which")
    func madeAt() throws {
        let brief = MorningBrief(date: "2026-10-17", generatedAt: "2026-10-17T11:02:00Z", lines: [], coverageLine: "")
        let zone = try #require(TimeZone(identifier: "America/New_York"))
        let sameDay = try #require(DueDay("2026-10-17"))
        let nextDay = try #require(DueDay("2026-10-18"))
        #expect(brief.madeAt(today: sameDay, zone: zone, locale: dayLocale) == "7:02\u{202F}AM")
        #expect(brief.madeAt(today: nextDay, zone: zone, locale: dayLocale) == "Oct 17, 7:02\u{202F}AM")
    }
}
