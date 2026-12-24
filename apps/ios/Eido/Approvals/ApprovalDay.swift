import Foundation

/// A proposed event on its first day, with that day's Apple Calendar around it. It says where things
/// overlap, on its later days too, and never that a time is free, because it knows one calendar only.
struct ApprovalDay: Equatable, Sendable {
    struct Block: Equatable, Identifiable, Sendable {
        let id: Int
        let title: String
        /// "10:30 AM to 11:00 AM". An event over several days says its days too.
        let times: String
        /// It goes on past the day it starts on.
        let spansDays: Bool
        let start: Date
        let end: Date
        let isProposed: Bool
        /// Its column, from the left, and how many columns share the space there.
        var lane = 0
        var lanes = 1
        /// The part it shares with the proposed event.
        var shared: DateInterval?
    }

    struct Hour: Equatable, Identifiable, Sendable {
        let at: Date
        let label: String
        var id: Date { at }
    }

    /// "Thu, Jan 7, 2027"
    let day: String
    /// Events that last the whole day.
    let allDay: [String]
    let hours: [Hour]
    /// The proposed event first, then the others by start.
    let blocks: [Block]
    /// "30 min overlap with Climbing", one for each.
    let overlaps: [String]
    /// The event being changed, as it is now, when it is on this day.
    let now: String?

    var start: Date { hours.first?.at ?? .distantPast }
    var end: Date { hours.last?.at ?? .distantFuture }

    /// More columns than this are too narrow to read, so they are listed instead.
    var isCrowded: Bool { blocks.contains { $0.lanes > 3 } }

    /// The proposed event has other days too, and its part of this one is too short a block to say them in.
    var hidesDays: Bool { blocks.contains { $0.isProposed && $0.spansDays && $0.end.timeIntervalSince($0.start) < 5400 } }

    /// How far around the proposed event the drawing goes to keep an overlapping one whole.
    private static let reach: TimeInterval = 3 * 3600

    /// The most days read around one event.
    static let mostDays = 3

    /// The days here that an event falls on, as "2027-01-07", and whether those are all of them.
    static func days(of event: ApprovalEvent, clock: ApprovalClock) -> (keys: [String], isAll: Bool) {
        let calendar = clock.calendar
        var keys: [String] = []
        var day = calendar.startOfDay(for: event.start)
        while day < event.end {
            guard keys.count < mostDays else { return (keys: keys, isAll: false) }
            keys.append(clock.dayKey(day))
            day = calendar.date(byAdding: .day, value: 1, to: day) ?? event.end
        }
        return (keys: keys, isAll: true)
    }

    /// Which days of an event that runs past midnight were looked at. Nil for one on a single day.
    static func checked(_ event: ApprovalEvent, clock: ApprovalClock) -> String? {
        let days = Self.days(of: event, clock: clock)
        guard days.isAll else { return "Checked only on its first \(mostDays) days. The first is drawn." }
        return days.keys.count > 1 ? "Checked on each of its \(days.keys.count) days. The first is drawn." : nil
    }

    /// Why what the Mac has of the calendar may be old or incomplete, by the cause core gives.
    static func caution(_ cause: String?) -> String {
        switch cause {
        case "not_synced": "eido has not read all of that day from Apple Calendar, so something may be missing."
        default: "The rest is Apple Calendar as last read. It can't be read right now."
        }
    }

    init(event: ApprovalEvent, around others: [ApprovalReads.DayEvent], clock: ApprovalClock) {
        let calendar = clock.calendar
        let midnight = calendar.startOfDay(for: event.start)
        let next = calendar.date(byAdding: .day, value: 1, to: midnight) ?? midnight.addingTimeInterval(86_400)
        let proposed = DateInterval(start: event.start, end: event.end)

        var blocks = [Block(
            id: 0, title: event.title, times: Self.times(proposed, clock), spansDays: event.end > next,
            start: event.start, end: min(event.end, next), isProposed: true)]
        var allDay: [String] = []
        var overlaps: [String] = []
        var now: String?
        for other in others.sorted(by: { $0.start < $1.start }) {
            let start = ISODate.parse(other.start)
            let named = other.title.isEmpty ? "Untitled" : ApprovalText.line(other.title)
            // Only the first day is drawn, so what is on a later one says so.
            let later = start.flatMap { $0 >= next ? clock.day($0) : nil }
            let title = later.map { "\(named) on \($0)" } ?? named
            if other.allDay {
                if other.id == event.changes { now = "\(title), all day" } else { allDay.append(title) }
                continue
            }
            guard let from = start, let to = ISODate.parse(other.end), to >= from else { continue }
            let span = DateInterval(start: from, end: to)
            if other.id == event.changes {
                now = "\(title), \(Self.times(span, clock))"
                continue
            }
            let shared = span.intersection(with: proposed).flatMap { $0.duration > 0 ? $0 : nil }
            if let shared { overlaps.append("\(Self.length(shared.duration)) overlap with \(title)") }
            guard later == nil else { continue }
            var block = Block(
                id: blocks.count, title: title, times: Self.times(span, clock),
                spansDays: from < midnight || to > next, start: max(from, midnight), end: min(to, next),
                isProposed: false)
            block.shared = shared.map {
                DateInterval(start: $0.start, end: max($0.start, min($0.end, next)))
            }
            blocks.append(block)
        }

        // The hours to draw: the event, what overlaps it, and an hour on each side.
        var first = event.start
        var last = min(event.end, next)
        for block in blocks where block.shared != nil {
            first = min(first, max(block.start, event.start.addingTimeInterval(-Self.reach)))
            last = max(last, min(block.end, event.end.addingTimeInterval(Self.reach)))
        }
        let top = max(midnight, Self.hour(atOrBefore: first.addingTimeInterval(-3600), from: midnight))
        let bottom = min(next, Self.hour(atOrAfter: last.addingTimeInterval(3600), from: midnight))
        hours = stride(from: top, through: bottom, by: 3600).map { Hour(at: $0, label: Self.hourLabel($0, clock)) }
        self.blocks = Self.inLanes(blocks.filter { $0.isProposed || ($0.end > top && $0.start < bottom) })
        self.allDay = allDay
        self.overlaps = overlaps
        self.now = now
        day = clock.day(event.start)
    }

    /// "1 h 30 min"
    static func length(_ duration: TimeInterval) -> String {
        let minutes = max(1, Int((duration / 60).rounded()))
        let hours = minutes / 60
        if hours == 0 { return "\(minutes) min" }
        return minutes % 60 == 0 ? "\(hours) h" : "\(hours) h \(minutes % 60) min"
    }

    /// An event that ends at midnight is on one day only.
    private static func times(_ span: DateInterval, _ clock: ApprovalClock) -> String {
        let calendar = clock.calendar
        let last = max(span.start, span.end.addingTimeInterval(-1))
        guard !calendar.isDate(span.start, inSameDayAs: last) else {
            return "\(clock.time(span.start)) to \(clock.time(span.end))"
        }
        let withYear = !calendar.isDate(span.start, equalTo: span.end, toGranularity: .year)
        func moment(_ date: Date) -> String { "\(clock.shortDay(date, withYear: withYear)), \(clock.time(date))" }
        return "\(moment(span.start)) to \(moment(span.end))"
    }

    private static func hourLabel(_ date: Date, _ clock: ApprovalClock) -> String {
        date.formatted(
            Date.FormatStyle(locale: clock.locale, calendar: clock.calendar, timeZone: clock.timeZone).hour())
    }

    private static func hour(atOrBefore date: Date, from midnight: Date) -> Date {
        midnight.addingTimeInterval((date.timeIntervalSince(midnight) / 3600).rounded(.down) * 3600)
    }

    private static func hour(atOrAfter date: Date, from midnight: Date) -> Date {
        midnight.addingTimeInterval((date.timeIntervalSince(midnight) / 3600).rounded(.up) * 3600)
    }

    /// Puts blocks that share a time side by side, the proposed one at the left.
    private static func inLanes(_ blocks: [Block]) -> [Block] {
        var placed: [Block] = []
        var group: [Block] = []
        var groupEnd = Date.distantPast
        func close() {
            var ends: [[DateInterval]] = []
            var done: [Block] = []
            for var block in group.filter(\.isProposed) + group.filter({ !$0.isProposed }) {
                let span = DateInterval(start: block.start, end: max(block.start, block.end))
                let lane = ends.firstIndex { taken in
                    !taken.contains { ($0.intersection(with: span)?.duration ?? 0) > 0 }
                } ?? ends.count
                if lane == ends.count { ends.append([]) }
                ends[lane].append(span)
                block.lane = lane
                done.append(block)
            }
            for var block in done {
                block.lanes = ends.count
                placed.append(block)
            }
            group = []
        }
        for block in blocks.sorted(by: { $0.start < $1.start }) {
            if block.start >= groupEnd { close() }
            group.append(block)
            groupEnd = max(groupEnd, block.end)
        }
        close()
        return placed.sorted { $0.id < $1.id }
    }
}
