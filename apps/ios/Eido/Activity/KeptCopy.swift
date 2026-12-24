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
        if was == nil { return "\(label) was added: \(now ?? "")" }
        if now == nil { return "\(label) was taken out. It was: \(was ?? "")" }
        let said = text.changes.prefix(8).map(Self.spoken)
        let more = text.changes.count - said.count
        return "\(label) \(said.joined(separator: "; "))" + (more > 0 ? "; and \(more) more changes" : "")
    }

    private static func spoken(_ change: ComparedChange) -> String {
        let was = change.was.trimmingCharacters(in: .whitespacesAndNewlines)
        let now = change.now.trimmingCharacters(in: .whitespacesAndNewlines)
        switch (was.isEmpty, now.isEmpty) {
        case (true, true): return "changed in its spacing"
        case (true, false): return "has added: \(now)"
        case (false, true): return "has lost: \(was)"
        case (false, false): return "changed from \(was) to \(now)"
        }
    }
}

/// The copy the owner approved of a change that was altered afterwards, checked on this iPhone: it
/// hashes to what was approved and has one reading.
struct KeptCopy: Equatable, Sendable {
    let kept: ActivityKept
    let approved: JSONValue
    /// What the record says now, read the same way. Nil when it can't be read.
    let current: JSONValue?
    /// Every field of either version, the ones that matter most first. When what it says now can't
    /// be read, the approved fields stand alone.
    let fields: [ComparedField]

    /// Nil when the copy is not the one that was approved.
    init?(_ kept: ActivityKept) {
        guard ApprovalChallenge.hash(of: kept.approved) == kept.approvedHash,
              let approved = try? StrictJSON.parse(kept.approved),
              approved["kind"]?.string == kept.kind, approved["args"]?.members != nil
        else { return nil }
        self.kept = kept
        self.approved = approved
        let current = kept.current.flatMap { try? StrictJSON.parse($0) }
        self.current = current
        fields = Self.fields(approved, current)
    }

    /// "Email to ada@example.com", or the title of the event or to-do.
    var name: String {
        let args = approved["args"]
        if let to = recipients.first {
            let what = kept.kind == "messages.send" ? "Text" : "Email"
            return recipients.count == 1 ? "\(what) to \(to)" : "\(what) to \(to) and \(recipients.count - 1) more"
        }
        if let title = args?["title"]?.string, !title.isEmpty { return title }
        return ActivityWords.kind(kept.kind)
    }

    /// Who the approved one goes to. Empty for a change that goes to nobody.
    var recipients: [String] {
        guard ActivityWords.sendsEmail(kept.kind) || kept.kind == "messages.send", let args = approved["args"]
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
            id: path, label: labels[key] ?? spaced(key), was: before, now: after, text: text,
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
