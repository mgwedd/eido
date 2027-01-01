import Foundation
import Testing

@testable import Eido

/// Times are written as hours of 18 October 2026 in UTC, so 11.5 is 11:30.
private func dayInstant(_ hour: Double) -> Date {
    // 2026-10-18T00:00:00Z
    Date(timeIntervalSince1970: 1_792_281_600 + hour * 3600)
}

private let dayWhole = DateInterval(start: dayInstant(0), end: dayInstant(24))

private func dayEvent(_ id: String, _ from: Double, _ to: Double, allDay: Bool = false) -> DayEvent {
    DayEvent(id: id, title: id, start: dayInstant(from), end: dayInstant(to), isAllDay: allDay)
}

struct DayLayoutTests {
    private func groups(_ events: [DayEvent]) -> [DayLayout.Group] { DayLayout.groups(events, in: dayWhole) }

    private func only(_ events: [DayEvent]) throws -> DayLayout.Cluster {
        let found = groups(events)
        guard found.count == 1, case .cluster(let cluster)? = found.first else {
            Issue.record("expected one cluster, found \(found)")
            throw CancellationError()
        }
        return cluster
    }

    /// The groups as short text: a cluster's ids joined with "|", a run's with "-".
    private func shape(_ events: [DayEvent]) -> [String] {
        groups(events).map { group in
            switch group {
            case .cluster(let cluster): cluster.rows.map(\.id).joined(separator: "|")
            case .run(let events): events.map(\.id).joined(separator: "-")
            }
        }
    }

    private func bar(_ track: Int, _ id: String, _ reach: Double, begins: Bool, ends: Bool) -> DayLayout.Bar {
        DayLayout.Bar(track: track, eventId: id, reach: reach, begins: begins, ends: ends)
    }

    @Test("an event that begins as another ends stays on the one line")
    func touching() {
        #expect(shape([dayEvent("b", 12, 13), dayEvent("a", 11, 12)]) == ["a", "b"])
    }

    @Test("two that overlap get a track each, and the bars end where the times do")
    func overlap() throws {
        let cluster = try only([dayEvent("call", 11, 12), dayEvent("boiler", 11.5, 12.5)])
        #expect(cluster.tracks == 2)
        #expect(cluster.rows.map(\.bars) == [
            [bar(0, "call", 1, begins: true, ends: false)],
            [bar(0, "call", 0.5, begins: false, ends: true), bar(1, "boiler", 1, begins: true, ends: true)],
        ])
        #expect(cluster.rows.map(\.overlaps) == [["boiler"], ["call"]])
    }

    @Test("events joined through a third are one cluster, and a free track is used again")
    func chain() throws {
        let cluster = try only([dayEvent("long", 9, 12), dayEvent("first", 9.5, 10), dayEvent("second", 10, 11)])
        #expect(cluster.tracks == 2)
        #expect(cluster.rows.map { $0.bars.last?.track } == [0, 1, 1])
        // `first` and `second` touch, and share no time.
        #expect(cluster.rows.map(\.overlaps) == [["first", "second"], ["long"], ["long"]])
    }

    @Test("of two that begin together the longer comes first and reaches past the other's row")
    func equalStarts() throws {
        let cluster = try only([dayEvent("short", 11, 11.5), dayEvent("long", 11, 12)])
        #expect(cluster.rows.map(\.id) == ["long", "short"])
        #expect(cluster.rows.map(\.bars) == [
            [bar(0, "long", 1, begins: true, ends: false)],
            [bar(0, "long", 1, begins: false, ends: true), bar(1, "short", 0.5, begins: true, ends: true)],
        ])
    }

    @Test("four tracks at most, and what is left goes into one row that still says what it overlaps")
    func crowded() throws {
        let events = (0..<6).map { dayEvent("e\($0)", 11 + Double($0) * 0.1, 12) }
        let cluster = try only(events)
        #expect(cluster.tracks == 4)
        #expect(cluster.rows.map(\.id) == ["e0", "e1", "e2", "e3"])
        #expect(cluster.more.map(\.id) == ["e4", "e5"])
        #expect(cluster.more.last?.overlaps == ["e0", "e1", "e2", "e3", "e4"])
    }

    @Test("three short ones back to back fold, two don't, and a long or late one ends the run")
    func runs() {
        let short = [dayEvent("a", 13, 13.25), dayEvent("b", 13.25, 13.75), dayEvent("c", 13.75, 14)]
        #expect(shape(short) == ["a-b-c"])
        #expect(shape(Array(short.prefix(2))) == ["a", "b"])
        #expect(shape(short + [dayEvent("hour", 14, 15)]) == ["a-b-c", "hour"])
        // A quarter of an hour of nothing is a gap; nine minutes are not.
        #expect(shape(Array(short.prefix(2)) + [dayEvent("later", 14, 14.25)]) == ["a", "b", "later"])
        #expect(shape(Array(short.prefix(2)) + [dayEvent("soon", 13.9, 14.25)]) == ["a-b-soon"])
    }

    @Test("a short event that is only proposed never folds, and its bar says that it waits")
    func proposed() throws {
        var waits = dayEvent("b", 13.25, 13.75)
        waits.intentId = "i-1"
        #expect(shape([dayEvent("a", 13, 13.25), waits, dayEvent("c", 13.75, 14)]) == ["a", "b", "c"])
        let cluster = try only([dayEvent("hour", 13, 14), waits])
        #expect(cluster.rows.last?.bars.map(\.waits) == [false, true])
    }

    @Test("a short event that overlaps another never folds")
    func runWithOverlap() {
        let events = [
            dayEvent("a", 13, 13.25), dayEvent("b", 13.25, 13.75), dayEvent("over", 13.5, 13.8), dayEvent("c", 13.8, 14),
        ]
        #expect(shape(events) == ["a", "b|over", "c"])
    }

    @Test("one that crosses midnight is drawn only for its part of the day")
    func midnight() throws {
        // From 11 PM the evening before to 2 AM, with another from 1 to 3 AM.
        let cluster = try only([dayEvent("night", -1, 2), dayEvent("early", 1, 3)])
        #expect(cluster.rows.last?.bars.first == bar(0, "night", 0.5, begins: false, ends: true))
        // Into the next day: the bar goes to the end of the day and no further.
        let late = try only([dayEvent("party", 22, 27), dayEvent("call", 23, 23.5)])
        #expect(late.rows.last?.bars == [
            bar(0, "party", 1, begins: false, ends: true), bar(1, "call", 0.5, begins: true, ends: true),
        ])
    }

    @Test("an event with no length keeps its place and takes no time from the next")
    func zeroLength() throws {
        #expect(shape([dayEvent("mark", 11, 11), dayEvent("next", 11.5, 12.5)]) == ["mark", "next"])
        let inside = try only([dayEvent("hour", 11, 12), dayEvent("mark", 11.5, 11.5)])
        #expect(inside.rows.last?.bars == [
            bar(0, "hour", 1, begins: false, ends: true), bar(1, "mark", 0, begins: true, ends: true),
        ])
        #expect(inside.rows.last?.overlaps == ["hour"])
    }

    @Test("a folded run gives each event its share, and one with no length still shows")
    func beads() {
        #expect(DayLayout.beads([dayEvent("a", 13, 13.5), dayEvent("b", 13.5, 13.75), dayEvent("c", 13.75, 14)])
            == [0.5, 0.25, 0.25])
        #expect(DayLayout.beads([dayEvent("a", 13, 13), dayEvent("b", 13, 13.25)]) == [0.25, 0.75])
    }

    @Test("the plan keeps all-day events apart and splits the rest at now")
    func plan() {
        let plan = DayPlan(events: [
            dayEvent("past", 9, 10), dayEvent("going", 10, 12), dayEvent("ahead", 13, 14),
            dayEvent("open day", 0, 24, allDay: true), dayEvent("trip", -30, 40), dayEvent("mark", 11, 11),
        ], day: dayWhole, now: dayInstant(11))
        #expect(plan.allDay.map(\.id) == ["open day", "trip"])
        #expect(plan.past.map(\.id) == ["cluster past"])
        // What begins this very minute is not over yet.
        #expect(plan.ahead.map(\.id) == ["cluster going", "cluster ahead"])
        #expect(plan.tracks == 2)
        #expect(plan.pastCount == 1)
        #expect(!plan.isOver)
    }

    @Test("every event that is over is counted, folded or side by side")
    func pastCount() {
        let plan = DayPlan(events: [
            dayEvent("a", 8, 8.5), dayEvent("b", 8.5, 8.75), dayEvent("c", 8.75, 9), dayEvent("long", 10, 12),
            dayEvent("beside", 11, 12),
        ], day: dayWhole, now: dayInstant(13))
        #expect(plan.past.count == 2)
        #expect(plan.pastCount == 5)
        #expect(plan.isOver)
    }

    @Test("a day with nothing ahead says so once, and is at rest only when it is clear")
    func free() {
        func plan(_ events: [DayEvent]) -> DayPlan { DayPlan(events: events, day: dayWhole, now: dayInstant(12)) }
        let clear = "Nothing is due and Apple Calendar is clear."
        #expect(DayWords.free(plan([]), isClear: true) == clear)
        #expect(DayWords.free(plan([]), isClear: false) == "No events today in Apple Calendar.")
        #expect(DayWords.free(plan([dayEvent("over", 9, 10)]), isClear: true) == clear)
        #expect(DayWords.free(plan([dayEvent("over", 9, 10)]), isClear: false) == nil)
        #expect(DayWords.free(plan([dayEvent("ahead", 13, 14)]), isClear: true) == nil)
        #expect(DayWords.free(plan([dayEvent("fair", 0, 24, allDay: true)]), isClear: true) == nil)
    }

    @Test("a day with a clock change is 23 or 25 hours, and an event across it keeps its real length")
    func clockChange() throws {
        let zone = try #require(TimeZone(identifier: "America/New_York"))
        let long = try #require(DueDay("2026-11-01")?.interval(in: zone))
        let short = try #require(DueDay("2026-03-08")?.interval(in: zone))
        #expect(long.duration == 25 * 3600)
        #expect(short.duration == 23 * 3600)
        // 12:30 AM to 2:30 AM on the wall is three hours that night. A call at 1:30 AM the second
        // time around begins two thirds of the way through it.
        let night = DayEvent(
            id: "night", title: "night", start: long.start.addingTimeInterval(1800),
            end: long.start.addingTimeInterval(1800 + 3 * 3600), isAllDay: false)
        let call = DayEvent(
            id: "call", title: "call", start: long.start.addingTimeInterval(2.5 * 3600),
            end: long.start.addingTimeInterval(3 * 3600), isAllDay: false)
        guard case .cluster(let cluster)? = DayLayout.groups([call, night], in: long).first else {
            Issue.record("the two overlap")
            return
        }
        #expect(cluster.rows.last?.bars == [
            bar(0, "night", 1, begins: false, ends: true), bar(1, "call", 0.5, begins: true, ends: true),
        ])
    }
}
