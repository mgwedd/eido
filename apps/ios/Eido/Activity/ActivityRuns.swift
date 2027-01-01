import Foundation

/// What one party changed one after another, as the gate counts it from the record (`GateAuditRun`).
struct ActivityRun: Decodable, Equatable, Identifiable, Sendable {
    struct Kind: Decodable, Equatable, Sendable {
        let kind: String
        let count: Int
    }

    struct Kept: Decodable, Equatable, Sendable {
        let kind: String
        let count: Int
        /// The newest few by name. Absent when eido knows none.
        let titles: [String]?
    }

    /// The first change of it.
    let id: String
    let party: String
    let from: String
    let to: String
    let changes: Int
    let kinds: [Kind]
    /// What can be undone now, newest first.
    let undoIds: [String]
    let undone: Int
    /// What eido can't take back, or can't any more.
    let cannotUndo: [Kept]

    /// How many stay as they are, whatever is pressed.
    var kept: Int { max(changes - undoIds.count - undone, 0) }

    /// The longest pause inside a run, as the gate counts one. After it, another change starts another run.
    static let longestPause: TimeInterval = 5 * 60

    /// Its last change is so recent that the next may still belong to it.
    func mayGoOn(now: Date) -> Bool {
        guard let last = ISODate.parse(to) else { return false }
        return now.timeIntervalSince(last) < Self.longestPause
    }

    /// Whether it changed the owner's to-dos without asking, so that Stop has something to stop.
    func changedTodosUnasked(_ entries: [ActivityEntry]) -> Bool {
        kinds.contains { ActivityIssue.accessArea($0.kind) == "todos" }
            && entries.contains { $0.actor == .auto && ($0.undoState != .none || $0.action == "execute") }
    }
}

/// One run with every change in it. A change made on its own has no run, and an id of nothing that
/// was changed has neither.
struct ActivityRunRead: Equatable, Sendable {
    let run: ActivityRun?
    let entries: [ActivityEntry]
}

/// One part of an item that an undo left as it is (`GateNotPutBack`).
struct ActivityLeft: Decodable, Equatable, Sendable {
    let field: String
    /// What stood there before eido changed it, where eido kept it.
    let before: String?

    /// A part this version has no word for keeps the gate's.
    var name: String {
        switch field {
        case "place": "list or day"
        default: field
        }
    }
}

/// How one change stands after Undo was asked for (`GateUndoRunOutcome`).
struct ActivityUndone: Decodable, Equatable, Sendable {
    enum Result: Equatable, Sendable {
        case undone
        /// It has no way back, or it was changed since.
        case cannot
        /// It was not undone, and another try may work.
        case unavailable
        /// It may have been undone.
        case unknown
        /// Under way, or waiting its turn.
        case running
    }

    let id: String
    let outcome: String
    let notPutBack: [ActivityLeft]?

    /// An ending this version does not know is one it can't vouch for.
    var result: Result {
        switch outcome {
        case "undone", "already_undone": .undone
        case "cannot": .cannot
        case "unavailable": .unavailable
        case "running": .running
        default: .unknown
        }
    }
}

/// What an undo left of one change, for the owner to put back by hand.
struct ActivityLeftOver: Equatable, Identifiable, Sendable {
    let id: String
    /// Which change it is about, where several were undone at once.
    let name: String?
    let parts: [ActivityLeft]

    /// "Not put back: notes, time."
    var text: String { "Not put back: \(parts.map(\.name).joined(separator: ", "))." }

    /// The parts where there was something to lose.
    var texts: [ActivityLeft] { parts.filter { $0.before?.isEmpty == false } }
}

/// The words for runs and for what an undo came to.
enum ActivityRunWords {
    static func party(_ id: String) -> String { id == "claude" ? "Claude" : ApprovalText.line(id) }

    static func changes(_ count: Int) -> String { count == 1 ? "1 change" : "\(count) changes" }

    /// "Claude made 12 changes".
    static func title(_ run: ActivityRun) -> String { "\(party(run.party)) made \(changes(run.changes))" }

    /// "Add a to-do 8, Complete a to-do 4", most first.
    static func kinds(_ run: ActivityRun) -> String {
        run.kinds.enumerated()
            .sorted { $0.element.count == $1.element.count ? $0.offset < $1.offset : $0.element.count > $1.element.count }
            .map { counted($0.element.kind, $0.element.count) }.joined(separator: ", ")
    }

    private static func counted(_ kind: String, _ count: Int) -> String { "\(ActivityWords.kind(kind)) \(count)" }

    /// "9:04 AM to 9:12 AM", or one time when both read the same.
    static func span(_ run: ActivityRun) -> String {
        let times = [run.from, run.to].compactMap(ISODate.parse).map { $0.formatted(date: .omitted, time: .shortened) }
        guard let first = times.first, let last = times.last else { return "" }
        return first == last ? first : "\(first) to \(last)"
    }

    /// Whether each row of it says its own time. Within an hour, the run's own span above them says when.
    static func timesRows(_ run: ActivityRun) -> Bool {
        guard let from = ISODate.parse(run.from), let to = ISODate.parse(run.to) else { return true }
        return to.timeIntervalSince(from) >= 3600
    }

    /// What stays, by name where eido knows it: "Buy soil, Water the plot and 4 more".
    static func kept(_ run: ActivityRun) -> String {
        run.cannotUndo.map { kept in
            let names = (kept.titles ?? []).map(ApprovalText.line)
            guard !names.isEmpty else { return counted(kept.kind, kept.count) }
            let rest = kept.count - names.count
            return names.joined(separator: ", ") + (rest > 0 ? " and \(rest) more" : "")
        }.joined(separator: ", ")
    }

    /// What came of undoing one change.
    static func one(_ item: ActivityUndone) -> ActivityNote {
        let left = [ActivityLeftOver(id: item.id, name: nil, parts: item.notPutBack ?? [])].filter { !$0.parts.isEmpty }
        switch item.result {
        case .undone:
            return ActivityNote(text: left.isEmpty ? "Undone." : "Undone, but not all of it.", left: left)
        case .cannot:
            return ActivityNote(
                text: left.isEmpty ? "This can't be undone any more." : "It was changed again since, so eido left it as it is.",
                isProblem: true, left: left)
        case .unavailable:
            return ActivityNote(text: "Not undone. eido couldn't get to it just now. Try again.", isProblem: true)
        case .unknown:
            return ActivityNote(text: "It is not known whether this was undone. Check the app it changed.", isProblem: true)
        case .running:
            return ActivityNote(text: "Still being undone. Look again in a minute.")
        }
    }

    /// What came of undoing a run: one sentence for each way it went, then what was left of which.
    static func many(_ items: [ActivityUndone], names: [String: String]) -> ActivityNote {
        func count(_ result: ActivityUndone.Result) -> Int { items.filter { $0.result == result }.count }
        let said: [(Int, String)] = [
            (count(.undone), "undone."), (count(.running), "still being undone."),
            (count(.unavailable), "not undone. Try again."), (count(.cannot), "can no longer be undone."),
            (count(.unknown), "may or may not be undone. Check in the app."),
        ]
        let left = items.compactMap { item -> ActivityLeftOver? in
            guard let parts = item.notPutBack, !parts.isEmpty else { return nil }
            return ActivityLeftOver(id: item.id, name: names[item.id], parts: parts)
        }
        return ActivityNote(
            text: said.filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }.joined(separator: " "),
            isProblem: count(.unavailable) + count(.cannot) + count(.unknown) > 0, left: left)
    }
}

extension GateClient {
    /// Every change of the run that a change belongs to, newest first, however far back it goes.
    func activityRun(_ id: String) async throws -> ActivityRunRead {
        var entries: [ActivityEntry] = []
        var run: ActivityRun?
        var before: Int?
        // A run has at most 200 changes.
        for _ in 0..<10 {
            let page: ActivityPage = try await api.get(
                "/api/gate/audit?limit=50&run=\(CoreClient.encode(id))" + (before.map { "&before=\($0)" } ?? ""))
            entries += page.entries
            run = run ?? page.runs?.first
            guard page.nextBefore != nil, let last = page.entries.last else { break }
            before = last.seq
        }
        return ActivityRunRead(run: run, entries: entries)
    }

    /// Takes changes back, newest first, and says how each stands. The gate does not wait for a long
    /// run to finish: asking again about one that is `running` repeats nothing.
    func activityUndo(_ ids: [String]) async throws -> [ActivityUndone] {
        struct Body: Encodable { let ids: [String] }
        struct Result: Decodable { let items: [ActivityUndone] }
        let result: Result = try await api.post("/api/gate/executions/undo", body: Body(ids: ids), timeout: 90)
        guard Set(ids).isSubset(of: result.items.map(\.id)) else { throw APIError.invalidResponse }
        return result.items
    }
}
