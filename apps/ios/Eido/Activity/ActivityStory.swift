import Foundation

/// Everything known about one change: the steps it took, why it did not run when it did not, and
/// the row of the record that says what it did.
struct ActivityStory: Equatable, Sendable {
    enum Ending: Equatable, Sendable {
        /// It was altered after it was approved, so it never ran.
        case altered
        /// It did not complete, or nobody knows.
        case notRun(ActivityNotRun)
        case done
        case undone
        case turnedDown
        case failed
        /// It still waits for the owner.
        case waiting
        /// Approved, with nothing recorded after that.
        case approved
        /// The record holds nothing by this id.
        case unknown
    }

    let id: String
    let steps: [ActivityStep]
    let item: ActivityNotRun?
    /// The row for the change itself, which says what it did and whether it can be undone.
    let entry: ActivityEntry?
    /// What was approved and what it became. Nil when it could not be read.
    let copy: AlteredCopy?
    let todo: ActivityTodo?

    var ending: Ending {
        if let item { return item.isAltered ? .altered : .notRun(item) }
        if entry?.undoState == .done { return .undone }
        switch steps.last?.to {
        case "executed": return steps.contains { $0.reason == "undone" } ? .undone : .done
        case "rejected": return .turnedDown
        case "failed": return .failed
        case "approved": return .approved
        case nil: return .unknown
        default: return .waiting
        }
    }

    /// What it is called: its own title, what was approved, the to-do's name, or what it does.
    var name: String {
        if let title = ActivityWords.name(item?.title) ?? ActivityWords.name(entry?.title) ?? copy?.name { return title }
        if let title = ActivityWords.name(todo?.title) { return title }
        if let entry { return ActivityWords.title(entry) }
        return item.map { ActivityWords.kind($0.kind) } ?? "A change"
    }

    /// What it did, under its name. Nil when the name already says it.
    var what: String? {
        if let entry {
            let words = ActivityWords.title(entry)
            return words == name ? nil : words
        }
        guard let item else { return nil }
        let words = ActivityWords.kind(item.kind)
        return words == name ? nil : words
    }

    /// The rule that stopped it. The steps of one let go while it waited do not say what kind it was, so
    /// that opens all the rules.
    var rule: ThingRef? {
        if let item { return ActivityIssue.rule(item) }
        return steps.last.map { $0.to == "rejected" && $0.reason == "closed" } == true ? ThingRef(.access) : nil
    }

    /// The last step, in words.
    var lastStep: String? {
        steps.last.map(ActivityHistoryWords.words)
    }

    var canUndo: Bool { entry?.undoState == .available }

    /// Only a draft saved in Gmail can be moved to the trash from here, as the gate allows it.
    var isGmailDraft: Bool { ending == .done && entry?.description == "Saved an email draft in Gmail" }
}

/// Reads a story. `near` is a row of the record known to be about it, so its page is read first.
struct ActivityStoryReader: Sendable {
    let gate: GateClient
    let core: CoreClient

    /// How many pages of the record are searched for the row of a change opened without one.
    static let maxPages = 10

    func read(_ id: String, near seq: Int? = nil) async throws -> ActivityStory {
        async let history = gate.activityHistory(id)
        async let stopped = gate.activityNotRun()
        let steps = try await history
        let item = try await stopped.first { $0.id == id }
        var copy: AlteredCopy?
        var entry: ActivityEntry?
        if let item {
            if item.isAltered { copy = try await altered(id) }
        } else if let done = steps.first(where: { $0.to == "executed" }) {
            entry = try await row(id, at: done.at, near: seq)
        }
        let todoId = item?.thingsTodoId ?? entry?.thingsTodoId
        // Only a help to recognise it, so a name that can't be read is left out.
        var todo: ActivityTodo?
        if let todoId { todo = (try? await core.activityTodos([todoId]))?.first }
        return ActivityStory(id: id, steps: steps, item: item, entry: entry, copy: copy, todo: todo)
    }

    /// Nil when the gate has nothing to show, or what it sent can't be read. Letting it go does not
    /// depend on it.
    private func altered(_ id: String) async throws -> AlteredCopy? {
        do {
            return try await gate.activityAltered(id).map(AlteredCopy.init)
        } catch where LoadProblem(error) == .failed {
            return nil
        }
    }

    /// The row the change itself left, looked for no further back than the time it ran.
    private func row(_ id: String, at stamp: String, near seq: Int?) async throws -> ActivityEntry? {
        guard let ran = ISODate.parse(stamp) else { return nil }
        var before = seq.map { $0 + 1 }
        for _ in 0..<Self.maxPages {
            let page = try await gate.activityPage(everything: false, before: before)
            if let found = page.entries.first(where: { $0.target == id && $0.action == "execute" }) { return found }
            guard page.nextBefore != nil, let last = page.entries.last,
                  let oldest = ISODate.parse(last.ts), oldest >= ran
            else { return nil }
            before = last.seq
        }
        return nil
    }
}

/// The steps of a change in words, oldest first.
enum ActivityHistoryWords {
    static func words(_ step: ActivityStep) -> String {
        let isYours = step.actor == "approver" || step.actor == "owner"
        switch step.to {
        case "proposed": return step.reason == "edited" ? "Your edit" : step.reason == "renewed" ? "You asked for it again" : "Suggested"
        case "pending": return "Asked for your approval"
        case "approved": return isYours ? "You approved it" : "Allowed by your rules"
        case "rejected": return rejected(step.reason, isYours: isYours, actor: step.actor)
        case "executed":
            if step.reason == "undone" { return "Undone" }
            return step.reason == "owner_resolved_happened" ? "You said that it went through" : "Done"
        case "failed":
            switch step.reason {
            case "altered_discarded": return "You discarded it"
            case "owner_resolved_not_happened": return "You said that it did not go through"
            case "hash_mismatch": return "Blocked, it had been altered"
            case "closed": return closed
            case "already_again": return askedAgain
            case "restored": return restored
            case let reason? where lapses[reason] != nil: return lapses[reason] ?? ""
            default: return "Did not go through"
            }
        default: return step.to.prefix(1).uppercased() + step.to.dropFirst()
        }
    }

    static func state(_ step: ActivityStep, isLast: Bool) -> FlowState {
        switch step.to {
        case "failed":
            return ["owner_resolved_not_happened", "altered_discarded"].contains(step.reason) ? .done : .stopped
        case "pending": return isLast ? .waiting : .done
        default: return .done
        }
    }

    private static let closed = "Your rules no longer let this be done, so eido let it go"
    private static let askedAgain = "Asked for again meanwhile, so eido let this one go"

    private static let restored = "eido was put back from a backup, so this was let go"

    /// Why its time was up.
    static let lapses = [
        "lapsed_waited": "It waited too long, so eido let it go",
        "lapsed_event_began": "The event has begun, so eido let it go",
        "lapsed_moved_on": "The conversation moved on, so eido let it go",
        "lapsed_approval_old": "It could not run within a day of your approval, so eido let it go",
        "lapsed_replaced": "Its routine made a newer one, so eido let it go",
        "lapsed_routine_changed": "You changed or deleted its routine, so eido let it go",
    ]

    private static func rejected(_ reason: String?, isYours: Bool, actor: String) -> String {
        switch reason {
        case "edited": return "Replaced by your edit"
        // One that the rules never allowed did not wait first.
        case "closed": return actor == "policy" ? "Not allowed by your rules" : closed
        case "already_again": return askedAgain
        case let reason? where lapses[reason] != nil: return lapses[reason] ?? ""
        case "todo_completed": return "Already done in Things, so eido let it go"
        case "todo_canceled": return "Already cancelled in Things, so eido let it go"
        case "reminder_completed": return "Already done in Apple Reminders, so eido let it go"
        case "sort_replaced": return "Replaced by a newer choice of what to clear"
        case "restored": return restored
        default: break
        }
        guard isYours else {
            return actor == "policy" ? "Not allowed by eido's rules" : "Stopped, because it no longer matched what was shown"
        }
        guard let reason, reason != "other", RejectReason(rawValue: reason) != nil else { return "You said no" }
        return "You said no: \(reason.replacingOccurrences(of: "_", with: " "))"
    }
}
