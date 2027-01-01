import Foundation

/// One line of a day: a change eido made or was told not to make, or one other row of the record.
struct ActivityDeed: Identifiable, Equatable, Sendable {
    enum Group: Equatable, Sendable {
        /// It was stopped, or something did not match what it should.
        case stopped
        /// The owner decided it.
        case yours
        /// eido did it without asking.
        case alone
        /// Anything else in the record: sign-ins, settings, connections, a suggestion that was let go.
        case other
        /// Something eido only looked at.
        case read
    }

    let entry: ActivityEntry
    let date: Date
    let group: Group
    /// What it is called when the gate has a title for it.
    let name: String?
    /// What happened, in words.
    let what: String
    /// The part beside the time that says who decided it or how it ended.
    let note: String?
    /// The run it stands for, with every other change in it.
    var run: ActivityRun?

    var id: Int { entry.seq }
    var undo: ActivityUndo { entry.undoState }
    /// The proposal behind it, which has a screen of its own. Nil for any other row.
    var intentId: String? { entry.intentId }

    /// The title of its row. `todo` is what Things calls the to-do it names by id.
    func title(_ todo: ActivityTodo?) -> String {
        name ?? ActivityWords.name(todo?.title) ?? what
    }

    /// The line under the title: what happened when the title is a name, the time, and the note.
    func detail(_ todo: ActivityTodo?, timed: Bool = true) -> String {
        [title(todo) == what ? nil : what, timed ? date.formatted(date: .omitted, time: .shortened) : nil, note]
            .compactMap { $0 }.joined(separator: ", ")
    }
}

/// One day of the record, newest first.
struct ActivityDay: Identifiable, Equatable, Sendable {
    let id: Date
    let label: String
    let deeds: [ActivityDeed]

    /// Holds something eido changed or was told not to, not only sign-ins and the like.
    var hasChanges: Bool { deeds.contains { $0.group != .other && $0.group != .read } }

    func of(_ group: ActivityDeed.Group) -> [ActivityDeed] { deeds.filter { $0.group == group } }

    /// How many things those are, with every change of a run counted.
    func count(_ group: ActivityDeed.Group) -> Int { of(group).reduce(0) { $0 + ($1.run?.changes ?? 1) } }
}

/// Turns rows of the record into days. A change leaves a row for every step it takes; here it is
/// one line, for how it ended.
enum ActivityDays {
    /// The gate's sentences for a decision about a change (`audit-description.ts`), which are the
    /// only sign of it in the record's rows. A sentence this version does not know is shown as sent.
    private enum Decision {
        case bookkeeping, approved, allowed, rejected, settled(String), saidDone, saidNotDone, mismatch

        init?(_ sentence: String?) {
            switch sentence {
            case "Asked for your approval", "Replaced by your edit": self = .bookkeeping
            case "You approved it": self = .approved
            case "Allowed by your rules": self = .allowed
            case "You rejected it": self = .rejected
            case "Already done in Things, so eido let it go", "Already done in Apple Reminders, so eido let it go":
                self = .settled("you had done it")
            case "Already cancelled in Things, so eido let it go": self = .settled("you had cancelled it")
            case "Not allowed by your rules", "Your rules no longer let this be done, so eido let it go":
                self = .settled("your rules do not allow it")
            case "Asked for again meanwhile, so eido let this one go": self = .settled("it was asked for again")
            case "You said that it went through": self = .saidDone
            case "You said that it did not go through": self = .saidNotDone
            case "Stopped, because it no longer matched what was shown", "Not allowed by eido's rules": self = .mismatch
            default: return nil
            }
        }
    }

    /// `entries` newest first. `hidden` holds the changes shown elsewhere: what needs the owner.
    static func days(
        _ entries: [ActivityEntry], hidden: Set<String> = [], runs: [ActivityRun] = [], now: Date,
        calendar: Calendar = .current
    ) -> [ActivityDay] {
        let deeds = folded(Self.deeds(entries, hidden: hidden), runs)
        var days: [ActivityDay] = []
        var start = 0
        while start < deeds.count {
            let day = calendar.startOfDay(for: deeds[start].date)
            let end = deeds[start...].firstIndex { calendar.startOfDay(for: $0.date) != day } ?? deeds.count
            days.append(ActivityDay(
                id: day, label: ActivityTime.day(day, now: now, calendar: calendar), deeds: Array(deeds[start..<end])))
            start = end
        }
        return days
    }

    static func deeds(_ entries: [ActivityEntry], hidden: Set<String> = []) -> [ActivityDeed] {
        var rows: [String: [ActivityEntry]] = [:]
        for entry in entries {
            if let intent = entry.intentId { rows[intent, default: []].append(entry) }
        }
        var seen: Set<String> = []
        var deeds: [ActivityDeed] = []
        for entry in entries {
            guard let intent = entry.intentId else {
                if let deed = record(entry) { deeds.append(deed) }
                continue
            }
            guard !hidden.contains(intent), seen.insert(intent).inserted, let mine = rows[intent] else { continue }
            if let deed = change(mine) { deeds.append(deed) }
        }
        return deeds.sorted { $0.date == $1.date ? $0.id > $1.id : $0.date > $1.date }
    }

    /// What was done without asking, with the changes of one run in one line, where its last one is.
    /// A change the owner approved stays a line of its own.
    static func folded(_ deeds: [ActivityDeed], _ runs: [ActivityRun]) -> [ActivityDeed] {
        let known = Dictionary(runs.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var placed: Set<String> = []
        return deeds.compactMap { deed in
            // A row can have been read before its run had a second change, and then does not name it. The
            // run's id is that of its first change.
            guard deed.group == .alone, deed.entry.action == "execute",
                  let run = deed.entry.run.flatMap({ known[$0] }) ?? known[deed.entry.target]
            else { return deed }
            guard placed.insert(run.id).inserted else { return nil }
            var line = deed
            line.run = run
            return line
        }
    }

    /// The one line for a change, from its rows, newest first. Nil while it still waits.
    private static func change(_ rows: [ActivityEntry]) -> ActivityDeed? {
        let name = rows.lazy.compactMap { ActivityWords.name($0.title) }.first
        // Once a change is done it stays done, whatever a later undo or check wrote about it.
        if let done = rows.first(where: { $0.action == "execute" }) {
            let approved = done.actor == .you
            return deed(
                done, approved ? .yours : .alone, name: name, what: ActivityWords.title(done),
                note: done.undoState == .done ? "undone" : approved ? "you approved it" : nil)
        }
        for row in rows {
            if row.action.hasPrefix("execute.refused.") || row.action.hasPrefix("execute.failed.")
                || row.action == "execute.outcome_unknown" || row.action.hasPrefix("alert.") {
                return deed(row, .stopped, name: name, what: ActivityWords.title(row), note: nil)
            }
            guard row.action == "intent.transition" else { continue }
            guard let decision = Decision(row.description) else {
                return deed(row, row.actor == .you ? .yours : .other, name: name, what: ActivityWords.title(row), note: nil)
            }
            switch decision {
            case .bookkeeping: return nil
            // Allowed and not run yet: it shows once it has run, or under what needs the owner.
            case .allowed: return nil
            case .approved: return deed(row, .yours, name: name, what: "A change", note: "you approved it")
            case .rejected: return deed(row, .yours, name: name, what: "A suggested change", note: "you said no")
            case .settled(let why): return deed(row, .other, name: name, what: "Let a suggestion go", note: why)
            case .saidDone: return deed(row, .yours, name: name, what: "A change", note: "you said it happened")
            case .saidNotDone: return deed(row, .yours, name: name, what: "A change", note: "it did not happen")
            case .mismatch: return deed(row, .stopped, name: name, what: ActivityWords.title(row), note: nil)
            }
        }
        return nil
    }

    /// A row that is about no change.
    private static func record(_ entry: ActivityEntry) -> ActivityDeed? {
        let connector = ActivityWords.connector(entry)
        let group: ActivityDeed.Group = ActivityWords.isRead(entry.action) ? .read
            : ActivityWords.isAlert(entry.action) ? .stopped : .other
        return deed(entry, group, name: nil, what: ActivityWords.title(entry), note: connector)
    }

    /// Nil for a row whose time can't be read: it belongs to no day.
    private static func deed(
        _ entry: ActivityEntry, _ group: ActivityDeed.Group, name: String?, what: String, note: String?
    ) -> ActivityDeed? {
        guard let date = ISODate.parse(entry.ts) else { return nil }
        return ActivityDeed(entry: entry, date: date, group: group, name: name, what: what, note: note)
    }
}

/// How days and times read here.
enum ActivityTime {
    /// "Today", "Yesterday", or the date, with its year when that is another one.
    static func day(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
           calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        let style = Date.FormatStyle(calendar: calendar, timeZone: calendar.timeZone)
            .weekday(.wide).month(.wide).day()
        return calendar.isDate(date, equalTo: now, toGranularity: .year)
            ? date.formatted(style) : date.formatted(style.year())
    }

    /// "Today, 9:04 AM".
    static func dayTime(_ stamp: String, now: Date = Date()) -> String {
        guard let date = ISODate.parse(stamp) else { return "" }
        return "\(day(date, now: now)), \(date.formatted(date: .omitted, time: .shortened))"
    }
}
