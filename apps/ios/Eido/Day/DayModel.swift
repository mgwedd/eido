import Foundation
import Observation

/// Everything the day's card reads. Each read stands alone, so one that fails leaves the rest of
/// the day on screen.
@MainActor
@Observable
final class DayModel {
    let events: Loader<DayEvents>
    let due: Loader<DueSoon>
    let brief: Loader<MorningBrief?>
    let connections: Loader<[DayConnection]>
    let done: Loader<DayDone>
    let notRun: Loader<[DayNotRun]>

    /// What a line of the brief that opens a card came to, by its extraction.
    private(set) var confirmations: [Int: Confirmation] = [:]

    enum Confirmation: Equatable, Sendable {
        case opening
        case nothingLeft
        case failed

        var message: String? {
            switch self {
            case .opening: nil
            case .nothingLeft: "Already confirmed."
            case .failed: "This did not open. Try again."
            }
        }
    }

    private let core: CoreClient
    /// The day the last new-day read was made for, so it is made once.
    private var turnedAt: Date?

    init(core: CoreClient, gate: GateClient, refused: @escaping @MainActor () async -> Bool) {
        self.core = core
        events = Loader(onRefused: refused) { try await core.dayEvents() }
        due = Loader(onRefused: refused) { try await core.dueSoon() }
        brief = Loader(onRefused: refused) { try await core.latestBrief() }
        connections = Loader(onRefused: refused) { try await gate.dayConnections() }
        // A day has at most 25 hours, so this reaches back to its start wherever the owner lives.
        done = Loader(onRefused: refused) { try await gate.dayDone(since: Date().addingTimeInterval(-25 * 3600)) }
        notRun = Loader(onRefused: refused) { try await gate.dayNotRun() }
    }

    /// Every read of the day.
    private var reads: [any Rereading] { [events, due, brief, connections, done, notRun] }

    var isReading: Bool { reads.contains { $0.isLoading } }
    /// How many of the reads have an answer to show.
    var answers: Int { reads.filter { $0.readAt != nil }.count }

    /// Reads everything again.
    func refresh() async {
        let reads = self.reads
        await withTaskGroup(of: Void.self) { group in
            for read in reads { group.addTask { await read.refresh() } }
        }
    }

    /// Reads the new day once, when the one on screen is over.
    func tick(_ now: Date) {
        guard let end = events.value?.interval.end, now >= end, turnedAt != end else { return }
        turnedAt = end
        Task { await refresh() }
    }

    // MARK: What the line shows

    /// The day core counts from, else this iPhone's.
    func today(_ now: Date) -> DueDay? {
        events.value?.day ?? due.value?.today ?? DueDay(now, in: .current)
    }

    var zone: TimeZone { events.value?.zone ?? .current }

    /// How many changes went through on this day.
    func doneCount(_ now: Date) -> Int {
        guard let times = done.value?.times else { return 0 }
        let start = events.value?.interval.start ?? Calendar.current.startOfDay(for: now)
        return times.filter { $0 >= start }.count
    }

    func didNotRun(_ now: Date) -> [DayNotRun] { (notRun.value ?? []).filter { $0.needsOwner(at: now) } }

    /// The connections that stopped. The calendar's own is left out while its row says so.
    var stopped: [DayConnection] {
        let isCalendarSaid = events.value?.unavailable != nil
        return (connections.value ?? []).filter {
            $0.stopped != nil && !(isCalendarSaid && $0.name == Self.calendarConnection)
        }
    }

    static let calendarConnection = "apple-eventkit"

    /// Due items by how far their day is, counted from the day on screen.
    func dueItems(_ now: Date, _ isWanted: (Int) -> Bool) -> [DueItem] {
        guard let soon = due.value, let today = today(now) else { return [] }
        return soon.items.filter { item in item.day.map { isWanted(today.days(to: $0)) } ?? false }
    }

    /// Nothing is late or due by tomorrow, and nothing waits. Only said when each of those is known:
    /// `waits` is nil when what waits could not be read.
    func isClear(_ now: Date, waits: Int?) -> Bool {
        guard waits == 0, events.problem == nil, due.value != nil, due.problem == nil else { return false }
        return dueItems(now, { $0 <= 1 }).isEmpty
    }

    /// Why something is missing, with how old the rest is when an earlier answer is still shown.
    func trouble(waiting: LoadProblem?) -> LoadTrouble? {
        let why = DayWords.problem([
            (what: "The calendar", problem: events.problem), (what: "What is due", problem: due.problem),
            (what: "What waits for you", problem: waiting), (what: "The morning brief", problem: brief.problem),
            (what: "Your connections", problem: connections.problem), (what: "What eido did", problem: done.problem),
            (what: "What didn't go through", problem: notRun.problem),
        ])
        guard let why else { return nil }
        let failed = reads.filter { $0.problem != nil }
        let isOffline = waiting == .offline || failed.contains { $0.problem == .offline }
        let age = failed.compactMap { $0.readAt }.min().map {
            LoadTrouble.age(DayWords.clock($0, zone), isPart: !isOffline)
        }
        return LoadTrouble(text: [why, age].compactMap { $0 }.joined(separator: " "), isOffline: isOffline)
    }

    // MARK: The brief

    /// Asks core for the card behind a line of the brief. Returns the proposal to open.
    func openConfirmation(_ extraction: Int) async -> String? {
        guard confirmations[extraction] != .opening else { return nil }
        confirmations[extraction] = .opening
        do {
            let intent = try await core.confirmCard(extraction: extraction)
            if intent == nil {
                confirmations[extraction] = .nothingLeft
            } else {
                confirmations.removeValue(forKey: extraction)
            }
            return intent
        } catch {
            confirmations[extraction] = .failed
            return nil
        }
    }
}
