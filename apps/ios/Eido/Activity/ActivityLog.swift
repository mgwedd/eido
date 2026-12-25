import Foundation
import Observation

/// What eido did, as far back as it has been read: the pages of the record, the changes that need
/// the owner, and the names Things has for the to-dos among them. In memory only.
@MainActor
@Observable
final class ActivityLog {
    enum More: Equatable { case idle, loading, failed }

    /// The changes that did not go through and still need the owner, newest first.
    private(set) var issues: [ActivityNotRun] = []
    /// Whether they could be read. The record itself may still have been.
    private(set) var issuesFailed = false
    private(set) var days: [ActivityDay] = []
    private(set) var more: More = .idle
    /// Where the next page starts. Nil when there is none.
    private(set) var cursor: Int?
    /// Also lists what eido only looked at.
    private(set) var showsReads = false
    /// The rows on screen are still those of the other choice.
    var isSwitching: Bool { hasLoaded && loadedReads != showsReads }
    private(set) var hasLoaded = false

    private(set) var todos: [String: ActivityTodo] = [:]
    /// What an altered change was called when it was approved, by its id.
    private(set) var approvedNames: [String: String] = [:]

    private let gate: GateClient
    private let core: CoreClient
    private var entries: [ActivityEntry] = []
    /// The runs those rows belong to, as last read, by id.
    private var runs: [String: ActivityRun] = [:]
    private var loadedReads = false
    private var generation = 0
    private var filled = 0

    init(gate: GateClient, core: CoreClient) {
        self.gate = gate
        self.core = core
    }

    /// Reads the newest page and what needs the owner, and folds them into what is loaded.
    func refresh(now: Date = Date()) async throws {
        generation += 1
        let current = generation
        let everything = showsReads
        let gate = gate
        async let newest = gate.activityPage(everything: everything)
        async let stopped = gate.activityNotRun()
        let page = try await newest
        var listed: [ActivityNotRun]?
        do { listed = try await stopped } catch is CancellationError { throw CancellationError() } catch { listed = nil }
        guard current == generation else { throw CancellationError() }

        if hasLoaded, loadedReads == everything {
            (entries, cursor) = Self.refreshed(entries, cursor: cursor, with: page)
        } else {
            entries = page.entries
            cursor = Self.next(after: page)
        }
        learn(page.runs)
        loadedReads = everything
        hasLoaded = true
        more = .idle
        issuesFailed = listed == nil
        if let listed { issues = ActivityIssue.needingOwner(listed, now: now) }
        arrange(now: now)
    }

    /// Reads the next older page. Does nothing while one is on its way.
    func showEarlier(now: Date = Date()) async {
        guard let before = cursor, more != .loading, !isSwitching else { return }
        let everything = loadedReads
        more = .loading
        do {
            let page = try await gate.activityPage(everything: everything, before: before)
            // A refresh or the other choice may have replaced the rows this page belongs under.
            guard cursor == before, loadedReads == everything else { return }
            let known = Set(entries.map(\.seq))
            entries += page.entries.filter { !known.contains($0.seq) }
            learn(page.runs)
            cursor = Self.next(after: page)
            more = .idle
            arrange(now: now)
        } catch {
            guard cursor == before, loadedReads == everything else { return }
            more = error is CancellationError ? .idle : .failed
        }
    }

    /// Keeps reading until there is something to show, for a record whose newest pages hold only
    /// sign-ins and the like. A few pages at most: the rest is behind "Show earlier".
    func fill() async {
        while hasLoaded, cursor != nil, more == .idle, filled < 3, !days.contains(where: \.hasChanges) {
            filled += 1
            await showEarlier()
        }
    }

    func toggleReads() { showsReads.toggle() }

    /// The to-dos and altered changes on screen that still have no name.
    var unnamed: [String] {
        var wanted: [String] = issues.filter { $0.title == nil }.compactMap(\.thingsTodoId)
        for day in days {
            wanted += day.deeds.filter { $0.name == nil && $0.run == nil }.compactMap(\.entry.thingsTodoId)
        }
        var seen: Set<String> = []
        let todoIds = wanted.filter { todos[$0] == nil && seen.insert($0).inserted }
        let altered = issues.filter { $0.isAltered && $0.title == nil && approvedNames[$0.id] == nil }
        return todoIds + altered.map(\.id)
    }

    /// Asks for those names. They only help to recognise a row, so without them the row stands.
    func readNames() async {
        let wanted = unnamed
        guard !wanted.isEmpty else { return }
        let altered = issues.filter { wanted.contains($0.id) }.map(\.id)
        let ids = wanted.filter { !altered.contains($0) }
        if let found = try? await core.activityTodos(ids) {
            for todo in found { todos[todo.id] = todo }
        }
        for id in altered.prefix(5) {
            guard let altered = try? await gate.activityAltered(id) else { continue }
            approvedNames[id] = AlteredCopy(altered).name
        }
    }

    /// What a change that needs the owner is called.
    func name(_ item: ActivityNotRun) -> String? {
        if let title = item.title ?? approvedNames[item.id] { return title }
        guard let title = item.thingsTodoId.flatMap({ todos[$0]?.title }), !title.isEmpty else { return nil }
        return title
    }

    private func learn(_ read: [ActivityRun]?) {
        for run in read ?? [] { runs[run.id] = run }
    }

    private func arrange(now: Date) {
        days = ActivityDays.days(entries, hidden: Set(issues.map(\.id)), runs: Array(runs.values), now: now)
    }

    nonisolated static func next(after page: ActivityPage) -> Int? {
        page.nextBefore == nil ? nil : page.entries.map(\.seq).min()
    }

    /// The loaded rows with the newest page read again: its rows replace what they cover, older ones
    /// stay. When so much is new that rows may be missing in between, only the new page stays.
    nonisolated static func refreshed(
        _ loaded: [ActivityEntry], cursor: Int?, with page: ActivityPage
    ) -> ([ActivityEntry], Int?) {
        guard let floor = page.entries.map(\.seq).min() else { return (loaded, cursor) }
        let older = loaded.filter { $0.seq < floor }
        let joins = loaded.contains { $0.seq >= floor }
        guard joins, !older.isEmpty else { return (page.entries, next(after: page)) }
        return (page.entries + older, cursor)
    }
}
