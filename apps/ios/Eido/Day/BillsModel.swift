import Foundation
import Observation

/// What is due, and what the owner did about it on this card. A change is made on the Mac only when
/// the owner taps, and can be undone on the spot.
@MainActor
@Observable
final class BillsModel {
    /// Where one row stands. A row with none is open.
    enum Mark: Equatable, Sendable {
        case saving
        /// Settled. `problem` is why undoing it did not work.
        case done(problem: DueChangeProblem?)
        case undoing
        case dismissed
        /// The owner said that the payment eido found is not this bill's.
        case notPaid
        case failed(DueChangeProblem)
    }

    let list: Loader<DueItems>
    /// The one item this card was opened for.
    let chosen: Loader<DueItem?>?

    private struct Change {
        var mark: Mark?
        /// When core last answered a change of it. A list read after that knows better.
        var answeredAt: Date?
        let item: DueItem
    }

    private var changes: [Int: Change] = [:]
    private let core: CoreClient
    private let changed: @MainActor () -> Void
    private let refused: @MainActor () async -> Bool

    init(
        core: CoreClient, obligation: String?, changed: @escaping @MainActor () -> Void,
        refused: @escaping @MainActor () async -> Bool
    ) {
        self.core = core
        self.changed = changed
        self.refused = refused
        list = Loader(onRefused: refused) { try await core.openDueItems() }
        if let obligation {
            let id = Int(obligation)
            chosen = Loader<DueItem?>(onRefused: refused) {
                // An id that is no number names nothing.
                guard let id, id > 0 else { return nil }
                return try await core.dueItem(id)
            }
        } else {
            chosen = nil
        }
    }

    /// The rows in the order they are due, late ones first and undated ones last. A row settled
    /// here stays until the card goes, so it can be undone.
    var rows: [DueItem] {
        let open = (list.value?.items ?? []).filter { !$0.isReply }
        let known = Set(open.map(\.id))
        let settled = changes.values.filter { !known.contains($0.item.id) && isKept($0) }.map(\.item)
        return Self.sorted((open + settled).filter { $0.id != chosenItem?.id })
    }

    /// The item the card was opened for, once it is read.
    var chosenItem: DueItem? { chosen?.value ?? nil }

    /// The item asked for does not exist.
    var isChosenMissing: Bool {
        guard let chosen, let answer = chosen.value else { return false }
        return answer == nil
    }

    static func sorted(_ items: [DueItem]) -> [DueItem] {
        items.sorted { first, second in
            switch (first.day, second.day) {
            case (let one?, let other?) where one != other: one < other
            case (.some, nil): true
            case (nil, .some): false
            default: first.id < second.id
            }
        }
    }

    private func isKept(_ change: Change) -> Bool {
        switch change.mark {
        case .done?, .undoing?: true
        // Reopened, and the list on screen is from before that.
        case nil: change.answeredAt.map { answered in (list.readAt ?? .distantPast) < answered } ?? false
        default: false
        }
    }

    /// Where `item` stands: what was done here, until core is read again after it. Then its word counts.
    func mark(_ item: DueItem) -> Mark? {
        guard let change = changes[item.id] else { return Self.stored(item) }
        // Read again after a change with no answer, core says that it was made.
        if case .failed? = change.mark, let stored = Self.stored(item) { return stored }
        guard let answeredAt = change.answeredAt else { return change.mark ?? Self.stored(item) }
        switch change.mark {
        case .saving?, .undoing?, .failed?, .notPaid?, .dismissed?: return change.mark
        case .done?, nil: break
        }
        guard let readAt = readAt(item), readAt > answeredAt else { return change.mark }
        // It can be done both here and there; what was said of undoing it stays.
        if case .done? = change.mark, item.status == "done" { return change.mark }
        return Self.stored(item)
    }

    private static func stored(_ item: DueItem) -> Mark? {
        switch item.status {
        case "done": .done(problem: nil)
        case "dismissed": .dismissed
        default: nil
        }
    }

    /// When core last said how `item` is. Nil for a row that is only kept here.
    private func readAt(_ item: DueItem) -> Date? {
        if chosenItem?.id == item.id { return chosen?.readAt }
        return list.value?.items.contains { $0.id == item.id } == true ? list.readAt : nil
    }

    /// The bank payment that seems to have paid it, unless the owner said that it did not.
    func hint(_ item: DueItem) -> PaidHint? {
        mark(item) == .notPaid ? nil : item.looksPaid
    }

    // MARK: Changes

    func settle(_ item: DueItem) async {
        guard !isBusy(item) else { return }
        set(item, .saving)
        do {
            try await core.changeDueItem(item.id, .done)
            changes[item.id]?.answeredAt = Date()
            set(item, .done(problem: nil))
            changed()
        } catch {
            await failed(item, error) { .failed($0) }
        }
    }

    func undo(_ item: DueItem) async {
        guard !isBusy(item) else { return }
        set(item, .undoing)
        do {
            try await core.changeDueItem(item.id, .reopen)
            changes[item.id]?.answeredAt = Date()
            set(item, nil)
            changed()
        } catch {
            await failed(item, error) { .done(problem: $0) }
        }
    }

    func sayNotPaid(_ item: DueItem) { set(item, .notPaid) }
    func undoNotPaid(_ item: DueItem) { set(item, nil) }

    private func isBusy(_ item: DueItem) -> Bool {
        let mark = changes[item.id]?.mark
        return mark == .saving || mark == .undoing
    }

    private func set(_ item: DueItem, _ mark: Mark?) {
        changes[item.id, default: Change(mark: nil, answeredAt: nil, item: item)].mark = mark
    }

    private func failed(_ item: DueItem, _ error: any Error, _ mark: (DueChangeProblem) -> Mark) async {
        let problem = DueChangeProblem(error)
        set(item, mark(problem))
        // With no answer, reading the list again shows what became of it. Nothing is sent twice.
        if problem == .noAnswer { changed() }
        if problem == .turnedAway { _ = await refused() }
    }
}

/// Where the diamonds stand on the line of what is due.
enum DueSpan {
    /// Later days than this are only in the list: they would press the near ones together.
    static let reach = 90

    struct Mark: Equatable, Sendable {
        let day: DueDay
        /// 0 at the start of the line, 1 at its end.
        let position: Double
        let isSettled: Bool
    }

    struct Line: Equatable, Sendable {
        let first: DueDay
        let last: DueDay
        let today: Double
        let marks: [Mark]
    }

    /// One mark for each day something is due, from the earliest late one or today to the last.
    static func line(_ items: [(day: DueDay, isSettled: Bool)], today: DueDay) -> Line? {
        let near = items.filter { today.days(to: $0.day) <= reach }
        guard let earliest = near.map(\.day).min(), let latest = near.map(\.day).max() else { return nil }
        let first = min(earliest, today)
        let last = max(latest, today)
        let length = Double(max(first.days(to: last), 1))
        let days = Dictionary(grouping: near, by: \.day)
        let marks = days.keys.sorted().map { day in
            Mark(
                day: day, position: Double(first.days(to: day)) / length,
                isSettled: days[day]?.allSatisfy(\.isSettled) ?? false)
        }
        return Line(first: first, last: last, today: Double(first.days(to: today)) / length, marks: marks)
    }
}
