import Foundation

/// How a day's timed events hang on the line. Events at the same time get tracks of their own and
/// join again when they are over; a run of short ones in a row folds into one.
///
/// Rows have no height here. A bar is told as a share of the row it crosses, so text can grow a
/// row and the bar grows with it.
enum DayLayout {
    /// More things at once than this and the rest go into one "+2" row.
    static let maxTracks = 4
    /// This many short events in a row fold.
    static let minRun = 3
    static let shortEvent: TimeInterval = 45 * 60
    static let shortGap: TimeInterval = 10 * 60

    /// The stretch of one event's bar that crosses one row.
    struct Bar: Equatable, Sendable {
        let track: Int
        let eventId: String
        /// How far down the row the bar reaches, 0 to 1.
        let reach: Double
        let begins: Bool
        let ends: Bool
        /// It is only proposed, so it is drawn dashed.
        var waits = false
    }

    /// One event's row. Its bar begins at the top of it.
    struct Row: Equatable, Identifiable, Sendable {
        let event: DayEvent
        let bars: [Bar]
        /// The other events that share some of its time, in the order they begin.
        let overlaps: [String]
        var id: String { event.id }
    }

    /// Events that overlap one another, directly or through others.
    struct Cluster: Equatable, Sendable {
        let rows: [Row]
        let tracks: Int
        /// What did not fit on the tracks.
        let more: [Row]
    }

    enum Group: Equatable, Identifiable, Sendable {
        case cluster(Cluster)
        /// Short events back to back.
        case run([DayEvent])

        var id: String {
            switch self {
            case .cluster(let cluster): "cluster \(cluster.rows.first?.id ?? "")"
            case .run(let events): "run \(events.first?.id ?? "")"
            }
        }

        var tracks: Int {
            switch self {
            case .cluster(let cluster): cluster.tracks
            case .run: 1
            }
        }

        /// How many events it holds.
        var count: Int {
            switch self {
            case .cluster(let cluster): cluster.rows.count + cluster.more.count
            case .run(let events): events.count
            }
        }
    }

    /// An event with the part of it that lies in the day, which is what the line draws.
    private struct Slot {
        let event: DayEvent
        let start: Date
        let end: Date

        /// One that may fold away with its neighbours. A proposed one waits for an answer.
        var isShort: Bool { end.timeIntervalSince(start) <= DayLayout.shortEvent && !event.isProposed }

        /// Two that begin together are at once, even when one of them has no length.
        func overlaps(_ other: Slot) -> Bool {
            start == other.start || (start < other.end && other.start < end)
        }
    }

    /// The timed events that touch `day`, in the order they begin; of two that begin together the
    /// longer is first.
    static func groups(_ events: [DayEvent], in day: DateInterval) -> [Group] {
        let slots = events.map { event in
            let start = min(max(event.start, day.start), day.end)
            return Slot(event: event, start: start, end: max(start, min(event.end, day.end)))
        }
        let sorted = slots.enumerated().sorted { first, second in
            if first.element.start != second.element.start { return first.element.start < second.element.start }
            if first.element.end != second.element.end { return first.element.end > second.element.end }
            return first.offset < second.offset
        }.map(\.element)
        return folded(clusters(sorted))
    }

    /// Splits sorted events wherever everything before has ended. One that begins as another ends
    /// does not overlap it.
    private static func clusters(_ sorted: [Slot]) -> [[Slot]] {
        var clusters: [[Slot]] = []
        var end = Date.distantPast
        for slot in sorted {
            if !clusters.isEmpty, slot.start < end {
                clusters[clusters.count - 1].append(slot)
                end = max(end, slot.end)
            } else {
                clusters.append([slot])
                end = slot.end
            }
        }
        return clusters
    }

    private static func folded(_ clusters: [[Slot]]) -> [Group] {
        var groups: [Group] = []
        var index = 0
        while index < clusters.count {
            let run = runLength(clusters, from: index)
            if run >= minRun {
                groups.append(.run(clusters[index..<index + run].flatMap { $0 }.map(\.event)))
                index += run
            } else {
                groups.append(.cluster(cluster(clusters[index])))
                index += 1
            }
        }
        return groups
    }

    /// How many short events follow one another from `start`, each soon after the one before.
    private static func runLength(_ clusters: [[Slot]], from start: Int) -> Int {
        var length = 0
        var end: Date?
        for cluster in clusters[start...] {
            guard cluster.count == 1, let slot = cluster.first, slot.isShort else { break }
            if let end, slot.start.timeIntervalSince(end) > shortGap { break }
            end = slot.end
            length += 1
        }
        return length
    }

    private static func cluster(_ slots: [Slot]) -> Cluster {
        // When each track is free again.
        var free: [Date] = []
        var placed: [(slot: Slot, track: Int)] = []
        var left: [Slot] = []
        for slot in slots {
            if let track = free.firstIndex(where: { $0 <= slot.start }) {
                free[track] = slot.end
                placed.append((slot: slot, track: track))
            } else if free.count < maxTracks {
                free.append(slot.end)
                placed.append((slot: slot, track: free.count - 1))
            } else {
                left.append(slot)
            }
        }
        let end = free.max() ?? .distantPast
        let rows = placed.indices.map { index -> Row in
            let from = placed[index].slot.start
            let to = index + 1 < placed.count ? placed[index + 1].slot.start : end
            let bars = placed[...index].compactMap { held -> Bar? in
                let begins = held.slot.event.id == placed[index].slot.event.id
                guard begins || held.slot.end > from else { return nil }
                return Bar(
                    track: held.track, eventId: held.slot.event.id, reach: reach(held.slot.end, from: from, to: to),
                    begins: begins, ends: held.slot.end <= to, waits: held.slot.event.isProposed)
            }
            return Row(event: placed[index].slot.event, bars: bars, overlaps: names(placed[index].slot, in: slots))
        }
        return Cluster(
            rows: rows, tracks: max(free.count, 1),
            more: left.map { Row(event: $0.event, bars: [], overlaps: names($0, in: slots)) })
    }

    /// Where `end` falls in the time from `from` to `to`. Two that begin together have no time
    /// between their rows, so a bar that goes on fills the first of them.
    private static func reach(_ end: Date, from: Date, to: Date) -> Double {
        guard end > from else { return 0 }
        guard to > from else { return 1 }
        return min(1, end.timeIntervalSince(from) / to.timeIntervalSince(from))
    }

    private static func names(_ slot: Slot, in slots: [Slot]) -> [String] {
        slots.filter { $0.event.id != slot.event.id && $0.overlaps(slot) }.map(\.event.name)
    }

    /// The share of a folded run each of its events takes, so a longer one shows longer. One with
    /// no length still shows.
    static func beads(_ events: [DayEvent]) -> [Double] {
        let lengths = events.map { max($0.end.timeIntervalSince($0.start), 5 * 60) }
        let total = lengths.reduce(0, +)
        return lengths.map { $0 / total }
    }
}

/// The day, sorted for the line: what is behind, and what is going on or ahead.
struct DayPlan: Equatable, Sendable {
    let allDay: [DayEvent]
    let past: [DayLayout.Group]
    let ahead: [DayLayout.Group]

    init(events: [DayEvent], day: DateInterval, now: Date) {
        // One that began before the day and ends after it takes the whole day, as an all-day one does.
        let isWhole = { (event: DayEvent) in event.isAllDay || (event.start <= day.start && event.end >= day.end) }
        allDay = events.filter(isWhole)
        let timed = events.filter { !isWhole($0) }
        past = DayLayout.groups(timed.filter { Self.isOver($0, now) }, in: day)
        ahead = DayLayout.groups(timed.filter { !Self.isOver($0, now) }, in: day)
    }

    /// Nothing is going on or still to come.
    var isOver: Bool { allDay.isEmpty && ahead.isEmpty }
    var pastCount: Int { past.map(\.count).reduce(0, +) }
    /// The most things at once anywhere on the line, which sets where the words begin.
    var tracks: Int { (past + ahead).map(\.tracks).max() ?? 1 }

    /// An event with no length is over once its minute has passed, not before it shows.
    private static func isOver(_ event: DayEvent, _ now: Date) -> Bool {
        event.end <= now && event.start < now
    }
}
