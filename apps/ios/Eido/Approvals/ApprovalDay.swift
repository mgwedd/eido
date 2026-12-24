import Foundation

/// A proposed event on its day, with that day's Apple Calendar around it. It says where things
/// overlap and never that a time is free, because it knows one calendar only.
struct ApprovalDay: Equatable, Sendable {
    struct Block: Equatable, Identifiable, Sendable {
        let id: Int
        let title: String
        /// "10:30 to 11:00 AM"
        let times: String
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

    /// How far around the proposed event the drawing goes to keep an overlapping one whole.
    private static let reach: TimeInterval = 3 * 3600

    init(event: ApprovalEvent, around others: [ApprovalReads.DayEvent], clock: ApprovalClock) {
        let calendar = clock.calendar
        let midnight = calendar.startOfDay(for: event.start)
        let next = calendar.date(byAdding: .day, value: 1, to: midnight) ?? midnight.addingTimeInterval(86_400)
        let proposed = DateInterval(start: event.start, end: event.end)

        var blocks = [Block(
            id: 0, title: event.title, times: Self.times(proposed, clock), start: event.start,
            end: min(event.end, next), isProposed: true)]
        var allDay: [String] = []
        var overlaps: [String] = []
        var now: String?
        for other in others.sorted(by: { $0.start < $1.start }) {
            let title = other.title.isEmpty ? "Untitled" : ApprovalText.visible(other.title)
            if other.allDay {
                if other.id == event.changes { now = "\(title), all day" } else { allDay.append(title) }
                continue
            }
            guard let from = ISODate.parse(other.start), let to = ISODate.parse(other.end), to >= from else { continue }
            let span = DateInterval(start: from, end: to)
            if other.id == event.changes {
                now = "\(title), \(Self.times(span, clock))"
                continue
            }
            var block = Block(
                id: blocks.count, title: title, times: Self.times(span, clock), start: max(from, midnight),
                end: min(to, next), isProposed: false)
            if let shared = span.intersection(with: proposed), shared.duration > 0 {
                block.shared = DateInterval(start: shared.start, end: max(shared.start, min(shared.end, next)))
                overlaps.append("\(Self.length(shared.duration)) overlap with \(title)")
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

    private static func times(_ span: DateInterval, _ clock: ApprovalClock) -> String {
        "\(clock.time(span.start)) to \(clock.time(span.end))"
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
