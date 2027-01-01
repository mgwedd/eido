import Foundation

/// What Things calls a to-do, and whether it is still open. Core reads it; it is never part of what
/// is approved.
struct ApprovalTodo: Decodable, Equatable, Sendable {
    let id: String
    let title: String
    let status: String

    /// "Already completed in Things", or nil while it is open.
    var settled: String? {
        switch status {
        case "completed": "Already completed in Things"
        case "canceled": "Already cancelled in Things"
        case "gone": "No longer an open to-do in Things"
        default: nil
        }
    }
}

/// The order and the words of the waiting list, as on the web.
enum WaitingQueue {
    /// Oldest first. Proposals of the same moment keep the server's order.
    static func ordered(_ items: [WaitingItem]) -> [WaitingItem] {
        let dated = items.enumerated().map { index, item in
            (index: index, at: ISODate.parse(item.createdAt) ?? .distantPast, item: item)
        }
        return dated.sorted { $0.at == $1.at ? $0.index < $1.index : $0.at < $1.at }.map(\.item)
    }

    /// The proposal after `id` in the list, then round to the first. Nil when nothing else waits.
    static func next(after id: String, in items: [WaitingItem]) -> String? {
        let ids = ordered(items).map(\.id)
        guard let place = ids.firstIndex(of: id) else { return ids.first }
        return ids.count > 1 ? ids[(place + 1) % ids.count] : nil
    }

    /// "3 waiting for you", or nil when nothing waits.
    static func title(count: Int) -> String? { count == 0 ? nil : "\(count) waiting for you" }

    /// Said under a list the gate cut.
    static func cut(listed: Int, of count: Int) -> String? {
        listed < count ? "These are the newest \(listed) of \(count)." : nil
    }

    /// How it is approved. None where the gate does not say, or says it in a word this version does not know.
    static func badge(_ item: WaitingItem) -> RowBadge? {
        switch item.confirm {
        case "passkey": RowBadge(symbol: Biometry.here.symbol, spoken: "Needs \(Biometry.here.name)")
        case "tap": RowBadge(symbol: "hand.tap", spoken: "A tap approves it")
        default: nil
        }
    }

    /// What an event or a reminder is called, where the list itself does not say: an invitation's own
    /// title, and what eido has for an id. Only an approval that was read knows it.
    static func readName(_ approval: CheckedApproval) -> String? {
        let about = approval.prepared.about
        let found: String? = switch approval.kind {
        case "calendar.create": approval.args["title"]?.string
        case "calendar.edit", "calendar.delete": about?.event?.now?.title
        case "apple.reminder_complete": about?.reminder?.title
        default: nil
        }
        guard let found, !found.isEmpty else { return nil }
        return ApprovalText.line(found)
    }

    /// One line that says what waits: the gate's title, else the name Things has for the to-do, else
    /// the name it had when it was read, else what it does.
    static func name(_ item: WaitingItem, todo: ApprovalTodo?, read: String? = nil) -> String {
        for name in [item.title, todo?.title, read] {
            if let name, !name.isEmpty { return ApprovalText.line(name) }
        }
        return ApprovalWords.describe(item.kind)
    }

    /// The kinds whose title from the gate already says what it does: "Email to ada@example.com".
    private static func saysAction(_ item: WaitingItem) -> Bool {
        item.title?.isEmpty == false
            && ["email.", "file.", "messages.", "confirm."].contains { item.kind.hasPrefix($0) }
    }

    /// The line under it. A subtitle the gate wrote stands in place of the wait.
    static func detail(_ item: WaitingItem, todo: ApprovalTodo?, read: String? = nil, now: Date) -> String {
        let does = ApprovalWords.describe(item.kind)
        var parts: [String] = []
        if let subtitle = item.subtitle {
            parts.append(ApprovalText.line(subtitle))
        } else if !saysAction(item), name(item, todo: todo, read: read) != does {
            parts.append(does)
        }
        if let settled = todo?.settled { parts.append(settled) }
        if item.rationaleFrom == "gate" { parts.append("Claude asked") }
        if let routine = item.routine { parts.append(routine.line) }
        if item.subtitle == nil, let wait = waited(since: item.createdAt, now: now) { parts.append(wait) }
        return parts.joined(separator: " \u{00B7} ")
    }

    /// "Waiting 22 h", in the largest whole unit.
    static func waited(since createdAt: String, now: Date) -> String? {
        guard let start = ISODate.parse(createdAt) else { return nil }
        let minutes = max(0, Int(now.timeIntervalSince(start) / 60))
        switch minutes {
        case 0: return "Waiting less than a minute"
        case ..<60: return "Waiting \(minutes) min"
        case ..<1440: return "Waiting \(minutes / 60) h"
        default: return "Waiting \(minutes / 1440) d"
        }
    }
}
