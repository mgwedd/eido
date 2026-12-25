import Foundation

/// One field of a change, as it was approved and as it said afterwards.
struct ComparedField: Identifiable, Equatable, Sendable {
    /// Where it stands in the payload: "args.to".
    let id: String
    let label: String
    /// Nil on a side where the field was not there.
    let was: String?
    let now: String?
    let text: ComparedText
    /// Shown even when it did not change, because the rest means little without it.
    let isMain: Bool

    var isChanged: Bool { text.isChanged }

    /// The change in words, for VoiceOver: "To changed from ada@example.com to eve@example.com".
    var spokenChange: String? {
        guard isChanged else { return nil }
        if was == nil { return "\(label) was added: \(Self.said(now ?? ""))" }
        if now == nil { return "\(label) was taken out. It was: \(Self.said(was ?? ""))" }
        let said = text.changes.prefix(8).map(Self.spoken)
        let more = text.changes.count - said.count
        return "\(label) \(said.joined(separator: "; "))" + (more > 0 ? "; and \(more) more changes" : "")
    }

    /// A text as it is on screen: of a long one only the start, as the rest is behind a button.
    private static func said(_ text: String) -> String {
        let shown = ApprovalText.visible(text)
        return ApprovalText.excerpt(shown)?.start ?? shown
    }

    private static func spoken(_ change: ComparedChange) -> String {
        let was = said(change.was).trimmingCharacters(in: .whitespacesAndNewlines)
        let now = said(change.now).trimmingCharacters(in: .whitespacesAndNewlines)
        switch (was.isEmpty, now.isEmpty) {
        case (true, true): return "changed in its spacing"
        case (true, false): return "has added: \(now)"
        case (false, true): return "has lost: \(was)"
        case (false, false): return "changed from \(was) to \(now)"
        }
    }
}

/// An altered change as it is shown: what was approved and what it became, field by field.
///
/// The gate matched the approved copy to the approval before it sent it. This iPhone keeps no copy of
/// its own, so it can't check that; it checks that what comes back to be approved again is this text.
/// Everything is compared as it was stored, and put on screen through `ApprovalText`.
struct AlteredCopy: Equatable, Sendable {
    let altered: ActivityAltered
    /// Nil when there is no copy, or only the start of one that is too long to send.
    let approved: JSONValue?
    /// What was stopped. Nil when it can't be read as a change.
    let current: JSONValue?
    /// Every field of either version, the ones that matter most first. With only one version to
    /// read, its fields stand alone and none of them claims to have changed.
    let fields: [ComparedField]

    init(_ altered: ActivityAltered) {
        self.altered = altered
        let approved = altered.approved.flatMap(Self.read)
        let current = Self.read(altered.became)
        self.approved = approved?["kind"]?.string == nil ? nil : approved
        self.current = current
        if let approved = self.approved {
            fields = Self.fields(approved, current)
        } else {
            fields = current.map { Self.fields($0, nil) } ?? []
        }
    }

    private static func read(_ text: ActivityAltered.Payload) -> JSONValue? {
        guard !text.cut, let value = try? StrictJSON.parse(text.payload), value.members != nil else { return nil }
        return value
    }

    /// What it would have done: as it was approved, when that is known.
    var kind: String { approved?["kind"]?.string ?? altered.kind }

    /// What was stopped says the same as what was approved: something beside it did not match.
    var isIntact: Bool {
        guard let approved = altered.approved else { return false }
        return approved.cut == altered.became.cut && approved.payload.utf8.elementsEqual(altered.became.payload.utf8)
    }

    /// It was put up again and turned down, so all that is left is to let it go.
    private var wasTurnedDown: Bool { altered.next?.state == "rejected" }

    /// It was put up again and approved, so nothing is left to choose.
    var isSettled: Bool { altered.next.map { $0.state != "pending" } ?? false && !wasTurnedDown }

    /// Whether `approval` holds the approved text on screen, byte for byte, or as far as it was sent.
    func isApproved(_ approval: CheckedApproval) -> Bool {
        guard let approved = altered.approved else { return false }
        let payload = approval.prepared.payload.utf8
        return approved.cut ? payload.starts(with: approved.payload.utf8) : payload.elementsEqual(approved.payload.utf8)
    }

    /// The hash of the whole approved text, worked out here.
    var approvedHash: String? {
        guard let approved = altered.approved, !approved.cut else { return nil }
        return ApprovalChallenge.hash(of: approved.payload)
    }

    // MARK: Words

    var headline: String {
        if isIntact { return "It could not go out as you approved it" }
        return altered.approvedAt == nil ? "It changed before it ran" : "It changed after you approved it"
    }

    /// What became of it, and what is left to do when it can't be put up again.
    var outcome: String {
        var parts: [String] = []
        if !recipients.isEmpty {
            let everyone = recipients.map(ApprovalText.line).joined(separator: ", ")
            parts.append("To \(ApprovalText.excerpt(everyone)?.start ?? everyone).")
        }
        if altered.resend != "may_have_run" { parts.append(ActivityIssue.nothingHappened(kind)) }
        if let note { parts.append(note) }
        return parts.joined(separator: " ")
    }

    private var note: String? {
        let ask = "Ask for it again if you still want it."
        if isSettled { return "This one is settled." }
        if wasTurnedDown { return "It was put up again and turned down." }
        if altered.approvedAt == nil { return "It needed no approval. \(ask)" }
        switch altered.resend {
        case "available", "resent": return nil
        case "no_copy": return "eido has no copy of what you approved. \(ask)"
        case "copy_changed": return "The copy of what you approved was altered too. \(ask)"
        case "may_have_run": return "It may have gone through. Check before you ask again."
        case "already_again": return "It was asked for again since. Decide that one instead."
        default: return ask
        }
    }

    /// "Email to ada@example.com", or the title of the event or to-do. Nil when what was approved
    /// can't be read: what was altered never names it.
    var name: String? {
        guard let args = approved?["args"] else { return nil }
        if let to = recipients.first.map(ApprovalText.line) {
            let what = kind == "messages.send" ? "Text" : "Email"
            return recipients.count == 1 ? "\(what) to \(to)" : "\(what) to \(to) and \(recipients.count - 1) more"
        }
        if let title = args["title"]?.string, !title.isEmpty { return ApprovalText.line(title) }
        return ActivityWords.kind(kind)
    }

    /// Who the approved one goes to. Empty for a change that goes to nobody.
    var recipients: [String] {
        guard ActivityWords.sendsEmail(kind) || kind == "messages.send", let args = approved?["args"]
        else { return [] }
        if let one = args["to"]?.string { return [one] }
        return ["to", "cc", "bcc"].flatMap { args[$0]?.strings ?? [] }
    }

    private static func fields(_ approved: JSONValue, _ current: JSONValue?) -> [ComparedField] {
        let before = leaves(approved)
        // With nothing to compare to, each field is compared to itself.
        let after = current.map { leaves($0) } ?? before
        let paths = Set(before.keys).union(after.keys)
        return paths.sorted { (rank($0), $0) < (rank($1), $1) }
            .map { field($0, was: before[$0], now: after[$0]) }
    }

    private static func field(_ path: String, was: JSONValue?, now: JSONValue?) -> ComparedField {
        let key = path.split(separator: ".").last.map(String.init) ?? path
        var before = was.map { spell($0, key: key) }
        var after = now.map { spell($0, key: key) }
        let isSame = identical(was, now)
        if !isSame, was != nil, now != nil, before == after {
            // They differ in a way the friendly form hides, so both are shown as they are stored.
            before = was.map { spell($0, key: "") }
            after = now.map { spell($0, key: "") }
        }
        var text = WordComparison.compare(before ?? "", after ?? "")
        if isSame {
            text = ComparedText(was: plain(before), now: plain(after), changes: [])
        } else if !text.isChanged {
            text = .whole(before ?? "", after ?? "")
        }
        return ComparedField(
            id: path, label: labels[key] ?? ApprovalText.line(spaced(key)), was: before, now: after, text: text,
            isMain: main.contains(key))
    }

    private static func plain(_ text: String?) -> [ComparedRun] {
        guard let text, !text.isEmpty else { return [] }
        return [ComparedRun(text: text, isChanged: false)]
    }

    /// The fields of a payload by their place in it. A list is one field.
    private static func leaves(_ value: JSONValue, at path: String = "") -> [String: JSONValue] {
        guard let members = value.members, !members.isEmpty else { return [path: value] }
        var found: [String: JSONValue] = [:]
        for (key, member) in members {
            for (place, leaf) in leaves(member, at: path.isEmpty ? key : "\(path).\(key)") { found[place] = leaf }
        }
        return found
    }

    /// A value as text. A list has one entry on each line, so an address is a word of its own.
    private static func spell(_ value: JSONValue, key: String) -> String {
        switch value {
        case .null: return "None"
        case .bool(let value): return value ? "Yes" : "No"
        case .number(let value):
            return value == value.rounded() && abs(value) < 1e15 ? String(Int(value)) : String(value)
        case .string(let text):
            if key == "kind" { return ActivityWords.kind(text) }
            if key == "connector" { return ActivityWords.place(text) }
            guard dates.contains(key), text.contains("T"), let date = ISODate.parse(text) else { return text }
            return date.formatted(date: .complete, time: .shortened)
        case .array(let items): return items.map { spell($0, key: key) }.joined(separator: "\n")
        case .object(let members):
            return members.sorted { $0.key < $1.key }
                .map { "\(spaced($0.key)): \(spell($0.value, key: $0.key))" }.joined(separator: ", ")
        }
    }

    /// Whether two values are the same bytes. Swift's own `==` takes two spellings that draw alike
    /// for one.
    private static func identical(_ a: JSONValue?, _ b: JSONValue?) -> Bool {
        switch (a, b) {
        case (nil, nil), (.null?, .null?): return true
        case (.bool(let a)?, .bool(let b)?): return a == b
        case (.number(let a)?, .number(let b)?): return a == b
        case (.string(let a)?, .string(let b)?): return a.utf8.elementsEqual(b.utf8)
        case (.array(let a)?, .array(let b)?):
            return a.count == b.count && zip(a, b).allSatisfy { identical($0, $1) }
        case (.object(let a)?, .object(let b)?):
            return a.count == b.count && a.allSatisfy { key, value in b[key].map { identical(value, $0) } ?? false }
        default: return false
        }
    }

    /// Who it goes to comes first, then who it is from, then what it says.
    private static func rank(_ path: String) -> Int {
        let key = path.split(separator: ".").last.map(String.init) ?? path
        return order.firstIndex(of: key) ?? order.count
    }

    private static let order = [
        "to", "cc", "bcc", "guests", "conversation", "from", "kind", "title", "subject", "body", "text", "note",
        "start", "end", "allDay", "due", "when", "deadline", "location", "path", "newName", "toPath", "content",
        "notes", "description",
    ]
    private static let main: Set<String> = [
        "to", "cc", "bcc", "guests", "title", "subject", "body", "text", "note", "start", "path", "newName", "toPath",
    ]
    private static let dates: Set<String> = ["start", "end", "due"]

    private static let labels: [String: String] = [
        "to": "To", "cc": "Cc", "bcc": "Bcc", "guests": "Guests", "from": "From", "subject": "Subject",
        "body": "Message", "text": "Message", "note": "Note", "title": "Title", "start": "Starts", "end": "Ends",
        "allDay": "All day", "due": "Due", "when": "When", "deadline": "Deadline", "location": "Location",
        "notes": "Notes", "description": "Notes", "content": "Content", "path": "File", "newName": "New name",
        "toPath": "New folder", "root": "Allowed folder", "conversation": "Conversation", "service": "Sent as",
        "connector": "Account", "kind": "What it does", "tags": "Tags", "checklist": "Checklist",
        "project": "Project", "area": "Area", "list": "List", "listId": "List", "calendarId": "Calendar",
        "messageIds": "Messages", "messageId": "Message it answers", "messageSha256": "Copy of that message",
        "replyAll": "Reply to all", "recipientDomains": "Domains it goes to", "draftId": "Draft",
        "sensitivity": "Marked", "add": "Labels added", "remove": "Labels taken off", "read": "Marked read",
    ]

    /// "eventUid" as "Event uid".
    private static func spaced(_ key: String) -> String {
        var words = ""
        for character in key {
            if character.isUppercase, !words.isEmpty { words += " " }
            words += words.isEmpty ? character.uppercased() : character.lowercased()
        }
        return words
    }
}
