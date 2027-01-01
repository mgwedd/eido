import Foundation

/// One labelled value of a proposal.
struct ApprovalField: Equatable, Identifiable, Sendable {
    /// What the value is the id of. The Mac may know its name, which is shown beside it.
    enum Named: Equatable, Sendable { case todo, calendar, reminderList, messages }

    let id: String
    let label: String
    let value: String
    /// A text of any length, shown apart from the short values.
    var isLong = false
    /// An id, which is shown but says little by itself.
    var isId = false
    var named: Named?
    /// Something to know about the value, in eido's words.
    var remark: String?

    /// The items of a value that is a list with one to a line.
    var lines: [String] { value.split(separator: "\n").map(String.init) }
}

/// Someone a proposal reaches.
struct ApprovalPerson: Equatable, Identifiable, Sendable {
    enum Role: String, Sendable { case to = "To", cc = "Cc", bcc = "Bcc", guest = "Guest" }

    let id: Int
    let role: Role
    let address: String
    /// "Business" or "Personal", when the proposal says how eido counts the address's domain.
    let counted: String?

    /// "Bcc, hidden from the others, Personal"
    var detail: String {
        [role == .bcc ? "Bcc, hidden from the others" : role.rawValue, counted].compactMap { $0 }.joined(separator: ", ")
    }
}

/// A text on its way to people: an email, a reply, a forward or a message.
struct ApprovalMessage: Equatable, Sendable {
    /// The earlier email this one answers or passes on. Its text is not in the proposal.
    struct Original: Equatable, Sendable {
        enum Use: Sendable { case answered, forwarded }
        let use: Use
        let documentId: String
    }

    let sender: String
    let senderDetail: String?
    let people: [ApprovalPerson]
    let subject: String?
    /// Nil for a forward with no note.
    let text: String?
    let original: Original?
}

/// When something would be in the calendar.
struct ApprovalEvent: Equatable, Sendable {
    let title: String
    let start: Date
    let end: Date
    /// Nil when the event is not one that has guests.
    let guests: [ApprovalPerson]?
    /// The id of the Apple event it changes, which may be on the same day.
    let changes: String?
}

/// A file's name or place, before and after.
struct ApprovalMove: Equatable, Sendable {
    let from: String
    let to: String
}

/// Everything an approval shows, read only from the checked payload. Each value of the payload is in
/// exactly one place here; what has no place of its own becomes a field under its own name, so
/// nothing in it can go unseen. The only value left out is the hash of the message a reply or a
/// forward is about, as on the web.
struct ApprovalContent: Equatable, Sendable {
    let kind: String
    /// "Email \u{00B7} Send"
    let heading: String
    /// "Send this email?"
    let question: String
    /// "Send"
    let button: String
    /// One line that tells this proposal from another: "Email to ada@example.com".
    let title: String
    /// The proposal's own name for the thing, or what it does when it has none. Nil when the
    /// message or its people already say it.
    let headline: String?
    /// What someone must know about the whole change.
    let aside: String?
    var message: ApprovalMessage?
    var event: ApprovalEvent?
    var move: ApprovalMove?
    let fields: [ApprovalField]
    /// The Things to-do it names.
    let todoId: String?

    /// Whom approving it reaches, in one line that stays beside the buttons: "To ada@example.com and
    /// 2 more, 1 hidden from the others". Nil when it reaches nobody.
    let reach: String?
    /// What Face ID says: the question without its mark, and whom it reaches.
    let faceReason: String

    /// Nil when the payload can't be shown exactly and in full: a part this kind needs is missing or
    /// of another type, or a number is too large to write out. Then there is nothing to approve.
    init?(_ approval: CheckedApproval, clock: ApprovalClock = .device) {
        guard let members = approval.payload.members, let args = approval.args.members else { return nil }
        let kind = approval.kind
        guard Self.hasItsParts(kind, args) else { return nil }
        let party = AccessParty.known.first { $0.id == approval.prepared.party }?.name
            ?? ApprovalText.line(approval.prepared.party)
        var parts = Parts(
            kind: kind, args: args, beside: members, clock: clock, party: party, most: approval.prepared.repliesMost)

        self.kind = kind
        heading = ApprovalWords.describe(kind)
        question = ApprovalWords.question(kind)
        button = ApprovalWords.button(kind)
        title = Self.title(kind, args)
        todoId = kind.hasPrefix("things.") ? args["id"]?.string : nil
        message = parts.takeMessage()
        event = parts.takeEvent()
        move = parts.takeMove()
        aside = Self.aside(kind, args, isNamed: approval.prepared.about?.event?.now != nil)
        let reached = Self.reached(kind, args)
        reach = reached?.line
        faceReason = [question.replacingOccurrences(of: "?", with: ""), reached?.reason]
            .compactMap { $0 }.joined(separator: " ")
        headline = message == nil ? parts.takeHeadline() : nil
        guard let fields = parts.takeFields() else { return nil }
        self.fields = fields
    }

    // MARK: - What a kind must have

    private enum Shape { case text, texts, flag }

    /// The fields a kind can't do without, as its schema has them. Where to, what and to whom are
    /// always among them, so a proposal without one says nothing the owner could approve.
    private static let needed: [String: [String: Shape]] = [
        "email.draft": ["to": .texts, "subject": .text, "body": .text],
        "email.send": ["to": .texts, "subject": .text, "body": .text],
        "email.reply": ["to": .texts, "body": .text, "messageId": .text, "messageSha256": .text, "replyAll": .flag],
        "email.forward": ["to": .texts, "messageId": .text, "messageSha256": .text],
        "email.label": ["messageIds": .texts],
        "email.archive": ["messageIds": .texts],
        "email.markRead": ["messageIds": .texts, "read": .flag],
        "email.trash": ["messageIds": .texts],
        "email.untrash": ["messageIds": .texts],
        "calendar.create": ["entity": .text, "title": .text, "start": .text, "end": .text, "allDay": .flag],
        "calendar.edit": ["eventUid": .text],
        "calendar.delete": ["eventUid": .text],
        "reminder.create": ["list": .text, "title": .text],
        "apple.event_create": ["calendarId": .text, "title": .text, "start": .text, "end": .text, "allDay": .flag],
        "apple.event_update": ["id": .text, "calendarId": .text, "title": .text, "start": .text, "end": .text, "allDay": .flag],
        "apple.reminder_create": ["listId": .text, "title": .text],
        "apple.reminder_complete": ["id": .text],
        "things.update_todo": ["id": .text],
        "things.schedule_todo": ["id": .text, "when": .text],
        "things.complete_todo": ["id": .text],
        "things.cancel_todo": ["id": .text],
        "things.add_project": ["title": .text],
        "file.create": ["root": .text, "path": .text, "content": .text],
        "file.rename": ["root": .text, "path": .text, "newName": .text],
        "file.move": ["root": .text, "path": .text, "toPath": .text],
        "file.delete": ["root": .text, "path": .text],
        "messages.send": ["to": .text, "service": .text, "text": .text, "conversation": .text],
    ]

    private static func hasItsParts(_ kind: String, _ args: [String: JSONValue]) -> Bool {
        (needed[kind] ?? [:]).allSatisfy { key, shape in
            switch shape {
            case .text: args[key]?.string != nil
            case .texts: args[key]?.strings != nil
            case .flag: args[key]?.bool != nil
            }
        }
    }

    // MARK: - Whom it reaches

    /// The one line, and how the question to Face ID goes on.
    private static func reached(_ kind: String, _ args: [String: JSONValue]) -> (line: String, reason: String)? {
        switch kind {
        case "email.send", "email.reply", "email.forward", "messages.send":
            // One address for a message, a list for an email.
            let to = args["to"]?.strings ?? [args["to"]?.string].compactMap { $0 }
            let hidden = args["bcc"]?.strings ?? []
            let all = to + (args["cc"]?.strings ?? []) + hidden
            guard let people = firstOf(all) else { return nil }
            let unseen = hidden.isEmpty || all.count == 1 ? "" : ", \(hidden.count) hidden from the others"
            return (line: "To \(people)\(unseen)", reason: "to \(people)")
        case "calendar.create":
            return firstOf(args["guests"]?.strings ?? []).map { (line: "Invites \($0)", reason: "to \($0)") }
        case "calendar.edit":
            guard let guests = args["guests"]?.strings else { return everyone }
            return firstOf(guests).map { (line: "Invites \($0)", reason: "and email \($0)") }
        case "calendar.delete": return everyone
        default: return nil
        }
    }

    /// Said when the payload does not name the guests an email goes to. `ApprovalFacts` may know them.
    static let everyone: (line: String, reason: String) = (
        line: "Emails everyone already on this event", reason: "and email everyone already on it")

    /// "ada@example.com and 2 more"
    private static func firstOf(_ addresses: [String]) -> String? {
        guard let first = addresses.first.map(ApprovalText.line) else { return nil }
        return addresses.count > 1 ? "\(first) and \(addresses.count - 1) more" : first
    }

    /// The gate emails every guest of a changed or cancelled event, and the proposal does not name
    /// them. A change that lists guests sets the whole list, and only those get the email. Where the
    /// gate says what the event is, `isNamed`, its guests are shown and this says no more of them.
    private static func aside(_ kind: String, _ args: [String: JSONValue], isNamed: Bool) -> String? {
        let toAll = "An email goes to everyone already on this event. eido can't show who."
        switch kind {
        case "calendar.delete" where isNamed: return nil
        case "calendar.edit" where isNamed: return "Only what is listed here changes."
        case "calendar.delete": return toAll
        case "calendar.edit":
            let email = switch args["guests"]?.items?.isEmpty {
            case nil: toAll
            case false?: "The guests listed here replace the ones on this event, and an email goes to them."
            case true?: "This takes every guest off this event, and they get no email about it."
            }
            return "Only what is listed here changes. \(email)"
        default: return nil
        }
    }

    // MARK: - The one line

    private static func title(_ kind: String, _ args: [String: JSONValue]) -> String {
        let named = args["title"]?.string.map(ApprovalText.line) ?? ""
        // One address for a message, a list for an email.
        let addresses: [String] = args["to"]?.strings ?? [args["to"]?.string ?? ""]
        let to = addresses.map(ApprovalText.line).joined(separator: ", ")
        func with(_ start: String, _ rest: String, _ join: String) -> String {
            rest.isEmpty ? start : "\(start)\(join)\(rest)"
        }
        switch kind {
        case "email.send": return with("Email", to, " to ")
        case "email.draft": return with("Draft", to, " to ")
        case "email.reply": return with("Reply", to, " to ")
        case "email.forward": return with("Forward", to, " to ")
        case "messages.send": return with("Text", to, " to ")
        case "email.sort": return "Clear \(emails(args["count"]))"
        case "email.label": return "Change labels on \(messages(args))"
        case "email.archive": return "Archive \(messages(args))"
        case "email.trash": return "Move \(messages(args)) to trash"
        case "email.untrash": return "Restore \(messages(args)) from trash"
        case "email.markRead": return "Mark \(messages(args)) \(args["read"]?.bool == false ? "unread" : "read")"
        case "calendar.create", "apple.event_create": return with("Create event", named, ": ")
        case "calendar.edit", "apple.event_update": return with("Change event", named, ": ")
        case "reminder.create", "apple.reminder_create": return with("Create reminder", named, ": ")
        case "file.create", "file.rename", "file.move", "file.delete":
            return with(ApprovalWords.action(kind), ApprovalText.line(args["path"]?.string ?? ""), ": ")
        default: return named.isEmpty ? ApprovalWords.action(kind) : named
        }
    }

    private static func messages(_ args: [String: JSONValue]) -> String {
        let count = args["messageIds"]?.items?.count ?? 0
        return count == 1 ? "1 message" : "\(count) messages"
    }

    private static func emails(_ count: JSONValue?) -> String {
        let count = Int(exactly: count?.number ?? 0) ?? 0
        return count == 1 ? "1 email" : "\(count.formatted()) emails"
    }

    // MARK: - Taking the payload apart

    /// What is left of the payload. A value is removed as it finds its place, and `takeFields`
    /// turns whatever remains into labelled fields.
    private struct Parts {
        let kind: String
        var args: [String: JSONValue]
        /// What stands beside `args` in the payload.
        var beside: [String: JSONValue]
        let clock: ApprovalClock
        /// Who asked for it, as the owner knows them.
        let party: String
        /// The most the rules let through of a reply.
        let most: RepliesMost?

        init(
            kind: String, args: [String: JSONValue], beside: [String: JSONValue], clock: ApprovalClock, party: String,
            most: RepliesMost?
        ) {
            self.party = party
            self.most = most
            self.kind = kind
            self.args = args
            self.beside = beside.filter { $0.key != "kind" && $0.key != "args" }
            self.clock = clock
        }

        private static let mailKinds: Set<String> = ["email.send", "email.draft", "email.reply", "email.forward"]

        // MARK: Messages

        mutating func takeMessage() -> ApprovalMessage? {
            if kind == "messages.send" {
                guard let to = args["to"]?.string, let service = args["service"]?.string,
                      let text = args["text"]?.string else { return nil }
                for key in ["to", "service", "text"] { args[key] = nil }
                let person = ApprovalPerson(id: 0, role: .to, address: ApprovalText.line(to), counted: nil)
                return ApprovalMessage(
                    sender: "You", senderDetail: ApprovalText.line(service), people: [person], subject: nil,
                    text: Self.shown(text), original: nil)
            }
            guard Self.mailKinds.contains(kind) else { return nil }
            let people = takePeople()
            let (sender, detail) = takeSender()
            let subject = args["subject"]?.string
            if subject != nil { args["subject"] = nil }
            let textKey = kind == "email.forward" ? "note" : "body"
            let text = args[textKey]?.string
            if text != nil { args[textKey] = nil }
            return ApprovalMessage(
                sender: sender, senderDetail: detail, people: people,
                subject: subject.map { $0.isEmpty ? "No subject" : ApprovalText.line($0) },
                text: text.map(Self.shown), original: takeOriginal())
        }

        private static func shown(_ text: String) -> String { text.isEmpty ? "Empty" : ApprovalText.visible(text) }

        /// The account it goes out from. The payload may name the service, the address, both or
        /// neither, and says no more than it does.
        private mutating func takeSender() -> (String, String?) {
            let address = beside["from"]?.string
            let service = beside["connector"]?.string.map(KnownConnector.name)
            if address != nil { beside["from"] = nil }
            if service != nil { beside["connector"] = nil }
            if let address { return (ApprovalText.line(address), service) }
            if let service { return (service, "Your account") }
            return ("You", "It does not say from which account")
        }

        private mutating func takePeople() -> [ApprovalPerson] {
            var people: [ApprovalPerson] = []
            let domains = readableDomains()
            var used: Set<String> = []
            let roles: [(String, ApprovalPerson.Role)] = [("to", .to), ("cc", .cc), ("bcc", .bcc)]
            for (key, role) in roles {
                guard let addresses = args[key]?.strings else { continue }
                args[key] = nil
                for address in addresses {
                    let domain = Self.domain(of: address)
                    if domains[domain] != nil { used.insert(domain) }
                    people.append(ApprovalPerson(
                        id: people.count, role: role, address: ApprovalText.line(address), counted: domains[domain]))
                }
            }
            // Each domain is said beside its people. When one belongs to nobody here, all of them
            // stay in the fields too.
            if used.count == domains.count, domains.count == beside["recipientDomains"]?.items?.count {
                beside["recipientDomains"] = nil
            }
            return people
        }

        private static func domain(of address: String) -> String {
            address.split(separator: "@", omittingEmptySubsequences: false).last.map { $0.lowercased() } ?? ""
        }

        /// How eido counts each domain, or nothing when an entry is not one this app can read.
        private func readableDomains() -> [String: String] {
            var counted: [String: String] = [:]
            for entry in beside["recipientDomains"]?.items ?? [] {
                guard let members = entry.members, members.count == 2, let domain = members["domain"]?.string,
                      let kind = members["kind"]?.string, counted[domain] == nil else { return [:] }
                switch kind {
                case "business": counted[domain] = "Business"
                case "personal", "provider": counted[domain] = "Personal"
                default: return [:]
                }
            }
            return counted
        }

        private mutating func takeOriginal() -> ApprovalMessage.Original? {
            guard kind == "email.reply" || kind == "email.forward",
                  let sha256 = args["messageSha256"]?.string,
                  sha256.wholeMatch(of: #/[0-9a-f]{64}/#) != nil else { return nil }
            args["messageSha256"] = nil
            return ApprovalMessage.Original(use: kind == "email.reply" ? .answered : .forwarded, documentId: sha256)
        }

        // MARK: Events

        private static let eventKinds: Set<String> = [
            "calendar.create", "calendar.edit", "apple.event_create", "apple.event_update",
        ]

        /// Where the event stands in the calendar, for the drawing. Only the guests are taken: the
        /// title, the times and the rest are written out in words as well.
        mutating func takeEvent() -> ApprovalEvent? {
            guard Self.eventKinds.contains(kind) else { return nil }
            let guests = takeGuests()
            guard let start = instant("start"), let end = instant("end"), end > start,
                  args["allDay"]?.bool != true, !mayBeAllDay else {
                // Nothing to draw, so the guests are written out with the rest.
                if let guests { args["guests"] = .array(guests.map { .string($0.address) }) }
                return nil
            }
            return ApprovalEvent(
                title: args["title"]?.string.map(ApprovalText.line) ?? ApprovalWords.action(kind),
                start: start, end: end, guests: guests,
                changes: kind == "apple.event_update" ? args["id"]?.string : nil)
        }

        private mutating func takeGuests() -> [ApprovalPerson]? {
            guard let guests = args["guests"]?.strings else { return nil }
            args["guests"] = nil
            return guests.enumerated().map { index, guest in
                ApprovalPerson(id: index, role: .guest, address: ApprovalText.line(guest), counted: nil)
            }
        }

        /// A change that does not say how long the event lasts. The event it changes may last all day,
        /// and then the gate counts only the dates.
        private var mayBeAllDay: Bool { kind == "calendar.edit" && args["allDay"] == nil }

        private func instant(_ key: String) -> Date? { args[key]?.string.flatMap(ISODate.parse) }

        // MARK: Files

        mutating func takeMove() -> ApprovalMove? {
            let toKey = kind == "file.rename" ? "newName" : "toPath"
            guard kind == "file.rename" || kind == "file.move",
                  let from = args["path"]?.string, let to = args[toKey]?.string else { return nil }
            args["path"] = nil
            args[toKey] = nil
            return ApprovalMove(from: ApprovalText.line(from), to: ApprovalText.line(to))
        }

        // MARK: The rest

        /// The title of something new. For a change to a to-do or an invitation the title is one of
        /// the changes, so it stays with the fields.
        mutating func takeHeadline() -> String {
            guard kind != "things.update_todo", kind != "calendar.edit",
                  let title = args["title"]?.string, !title.isEmpty else { return ApprovalWords.action(kind) }
            args["title"] = nil
            return ApprovalText.line(title)
        }

        /// Shown first, in this order. The others follow by name.
        private static let order = [
            "to", "cc", "bcc", "subject", "title", "start", "end", "allDay", "entity", "calendarId", "location", "guests",
        ]
        private static let long: Set<String> = ["body", "content", "description", "notes", "note", "text"]
        private static let ids: Set<String> = [
            "id", "calendarId", "listId", "messageId", "messageIds", "inReplyToMessageId", "draftId", "eventUid",
            "conversation", "sourceIntentId",
        ]

        /// Everything not taken yet, or nil when one of the values can't be shown.
        mutating func takeFields() -> [ApprovalField]? {
            var fields: [ApprovalField] = takeWhen().map { [$0] } ?? []
            if kind == "email.sort" {
                guard let groups = takeGroups() else { return nil }
                fields += groups
            }
            let keys = args.keys.sorted { one, other in
                let first = Self.order.firstIndex(of: one) ?? Self.order.count
                let second = Self.order.firstIndex(of: other) ?? Self.order.count
                return first == second ? one < other : first < second
            }
            for key in keys {
                guard let value = args[key], let text = words(key, value) else { return nil }
                var field = ApprovalField(id: key, label: ApprovalWords.label(kind, key), value: text)
                field.isLong = Self.long.contains(key)
                field.isId = Self.ids.contains(key)
                field.named = named(key)
                field.remark = remark(key, value)
                fields.append(field)
            }
            fields += cleared()
            for key in beside.keys.sorted() {
                guard let value = beside[key], let text = ApprovalText.plain(value) else { return nil }
                var field = besideField(key, value, text)
                if key == "replies" { field.remark = repliesLess(value) }
                fields.append(field)
            }
            return fields
        }

        /// What clearing an inbox does, group by group. The list's hash is left out, like a message's:
        /// the gate checks it. Nil when a group can't be read, a count can't be written out or the groups
        /// don't add up.
        private mutating func takeGroups() -> [ApprovalField]? {
            guard let groups = args["groups"]?.items, !groups.isEmpty, args["listSha256"]?.string != nil,
                  let count = args["count"]?.number, Int(exactly: count) != nil else { return nil }
            var fields: [ApprovalField] = []
            var sum = 0.0
            for (index, group) in groups.enumerated() {
                guard let members = group.members, members.count == 3, let name = members["name"]?.string,
                      let size = members["count"]?.number, Int(exactly: size) != nil, let change = members["change"].flatMap(Self.change) else { return nil }
                sum += size
                fields.append(ApprovalField(
                    id: "group.\(index)", label: ApprovalText.line(name),
                    value: "\(ApprovalContent.emails(members["count"])) \u{00B7} \(change)"))
            }
            guard sum == count else { return nil }
            for key in ["groups", "count", "listSha256"] { args[key] = nil }
            return fields
        }

        /// "Archive, label \u{201C}Boat\u{201D}, mark read"
        private static func change(_ value: JSONValue) -> String? {
            guard let members = value.members, let to = members["to"]?.string, let read = members["read"]?.bool,
                  Set(members.keys).isSubset(of: ["to", "folder", "label", "read"]) else { return nil }
            func quoted(_ text: String) -> String { "\u{201C}\(ApprovalText.line(text))\u{201D}" }
            var parts: [String]
            switch (to, members["folder"]) {
            case ("stay", nil): parts = ["Keep in inbox"]
            case ("archive", nil): parts = ["Archive"]
            case ("folder", .string(let folder)?): parts = ["Move to \(quoted(folder))"]
            default: return nil
            }
            switch members["label"] {
            case nil: break
            case .string(let label)?: parts.append("label \(quoted(label))")
            default: return nil
            }
            if read { parts.append("mark read") }
            return parts.joined(separator: ", ")
        }

        /// How much of the replies to an email whoever asked for it hears. The owner signs that with it.
        private func repliesHeard(_ value: JSONValue) -> String? {
            guard let choice = Self.repliesChoice(value) else { return nil }
            return heard(choice.see, choice.hide, days: choice.days)
        }

        /// What the owner's rules make of that choice, when it is less than it says. Not part of what
        /// is signed.
        private func repliesLess(_ value: JSONValue) -> String? {
            guard let most, let choice = Self.repliesChoice(value) else { return nil }
            let allowed = Set(most.hide.compactMap(AccessHide.init(rawValue:)))
            guard choice.see != 0, choice.see > most.see || !allowed.isSubset(of: choice.hide) else { return nil }
            let less = heard(min(choice.see, most.see), choice.hide.union(allowed), days: choice.days)
            return "Your rules allow less. \(less)"
        }

        private static func repliesChoice(_ value: JSONValue) -> (see: Int, hide: Set<AccessHide>, days: Int)? {
            guard let members = value.members, members.count == 3, let see = members["see"]?.number,
                  let days = members["days"]?.number, let named = members["hide"]?.strings else { return nil }
            let hide = named.compactMap(AccessHide.init(rawValue:))
            guard hide.count == named.count, let amount = Int(exactly: see), let length = Int(exactly: days) else { return nil }
            return (amount, Set(hide), length)
        }

        private func heard(_ see: Int, _ hide: Set<AccessHide>, days: Int) -> String {
            let gets = "\(party) gets \(AccessWords.see(see, .email))"
            if see <= 0 { return "\(gets) from the replies." }
            let hidden = see <= 10 || hide.isEmpty ? "" : ", with \(AccessWords.hidden(hide)) hidden"
            return "\(gets) of the replies, for \(days) days after it is sent\(hidden)."
        }

        private func besideField(_ key: String, _ value: JSONValue, _ text: String) -> ApprovalField {
            switch key {
            case "connector":
                ApprovalField(id: "beside.connector", label: "Account", value: value.string.map(KnownConnector.name) ?? text)
            case "from": ApprovalField(id: "beside.from", label: "From", value: text)
            case "recipientDomains": ApprovalField(id: "beside.recipientDomains", label: "Domains", value: text)
            case "sensitivity" where value.string == "sensitive":
                ApprovalField(id: "beside.sensitivity", label: "Marked", value: "Sensitive")
            case "replies": ApprovalField(id: "beside.replies", label: "Replies", value: repliesHeard(value) ?? text)
            case "answers": ApprovalField(id: "beside.answers", label: "Goes on with", value: text)
            default: ApprovalField(id: "beside.\(key)", label: ApprovalText.line(key), value: text)
            }
        }

        /// The start and the end as one line. Left as two fields when either is missing, as in a
        /// change to only one of them, can't be read, or may be days as well as times.
        private mutating func takeWhen() -> ApprovalField? {
            guard Self.eventKinds.contains(kind), !mayBeAllDay,
                  let start = args["start"]?.string, let end = args["end"]?.string,
                  let allDay = args["allDay"]?.bool ?? (args["allDay"] == nil ? false : nil) else { return nil }
            let value: String
            if allDay {
                guard let first = allDayText("start", start), let last = allDayText("end", end) else { return nil }
                value = ApprovalClock.allDay(first, last)
            } else {
                guard let from = ISODate.parse(start), let to = ISODate.parse(end) else { return nil }
                value = clock.span(from, to)
            }
            for key in ["start", "end", "allDay"] { args[key] = nil }
            return ApprovalField(id: "when", label: "When", value: value)
        }

        /// A day of an all-day event, as written. An Apple event's end is the day after its last, so
        /// the last day is shown.
        private func allDayText(_ key: String, _ text: String) -> String? {
            clock.plainDay(String(text.prefix(10)), offset: key == "end" && kind.hasPrefix("apple.") ? -1 : 0)
        }

        private func words(_ key: String, _ value: JSONValue) -> String? {
            if let text = value.string {
                if kind.hasPrefix("things."), key == "when" || key == "deadline" { return thingsDay(text) }
                if ["start", "end", "due", "modifiedAt"].contains(key) {
                    if key == "start" || key == "end", args["allDay"]?.bool == true, let day = allDayText(key, text) {
                        return day
                    }
                    if let date = ISODate.parse(text) { return clock.moment(date) }
                }
            }
            if key == "messageIds" || key == "checklist", let items = value.strings, !items.isEmpty {
                return items.map(ApprovalText.line).joined(separator: "\n")
            }
            if key == "priorLabels", let items = value.items, !items.isEmpty {
                let lines = items.compactMap { ApprovalText.plain($0) }
                return lines.count == items.count ? lines.joined(separator: "\n") : nil
            }
            return ApprovalText.plain(value, isLong: Self.long.contains(key))
        }

        /// A calendar day, or one of Things' own words.
        private func thingsDay(_ text: String) -> String {
            switch text {
            case "": "None"
            case "today": "Today"
            case "tomorrow": "Tomorrow"
            case "evening": "This evening"
            case "anytime": "Anytime"
            case "someday": "Someday"
            default: clock.plainDay(text) ?? ApprovalText.line(text)
            }
        }

        private func named(_ key: String) -> ApprovalField.Named? {
            switch key {
            case "id" where kind.hasPrefix("things."): .todo
            case "calendarId": .calendar
            case "listId": .reminderList
            case "messageIds": .messages
            default: nil
            }
        }

        /// What the value does beyond what it says: tags and a draft take something away, a time may
        /// count only as its day, and a day that is over is still used.
        private func remark(_ key: String, _ value: JSONValue) -> String? {
            if kind == "things.update_todo", key == "tags" { return "This replaces all the tags the to-do has now" }
            if kind == "email.send", key == "draftId" { return "Sending uses up this draft, so it leaves your drafts" }
            if mayBeAllDay, key == "start" || key == "end" {
                return value.string.flatMap { allDayText(key, $0) }.map { "If this event lasts all day, only the day counts: \($0)" }
            }
            guard kind.hasPrefix("things."), key == "when", let day = value.string,
                  ApprovalClock.plainDay(day) != nil, day < clock.dayKey(clock.now) else { return nil }
            return "This date has passed"
        }

        /// A change to an Apple event replaces all of it, so what it leaves out is emptied.
        private func cleared() -> [ApprovalField] {
            guard kind == "apple.event_update" else { return [] }
            return ["location", "notes"].filter { args[$0] == nil }.map { key in
                ApprovalField(
                    id: "cleared.\(key)", label: ApprovalWords.label(kind, key), value: "None",
                    remark: "Anything there now is removed")
            }
        }
    }
}
