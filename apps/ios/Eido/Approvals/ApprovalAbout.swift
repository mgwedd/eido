import Foundation

/// What the gate says beside a payload (`GateApprovalAbout`): the event, the emails or the reminder
/// that an id names, and the gate's own sentences. It is what eido has now, not part of what is
/// signed, and every text in it but those sentences comes from outside.
struct ApprovalAbout: Decodable, Equatable, Sendable {
    /// An event as its guests get it by email.
    struct Event: Decodable, Equatable, Sendable {
        let title: String
        let start: String
        let end: String
        let allDay: Bool
        let location: String?
        let description: String?
        let guests: [String]
    }

    struct Change: Decodable, Equatable, Sendable {
        /// Before the change. Nil for a new event.
        let now: Event?
        /// As every guest is sent it. Nil for a cancelled one.
        let sent: Event?
        let joins: [String]?
        let leaves: [String]?
    }

    struct Email: Decodable, Equatable, Sendable {
        let id: String
        let subject: String
        let from: String?
        let date: String?
    }

    struct Reminder: Decodable, Equatable, Sendable {
        let title: String
        let list: String
        let due: String?
    }

    /// The gate could not say what the change is about.
    struct Missing: Decodable, Equatable, Sendable {
        let text: String
        /// The owner can't decide without it.
        let waits: Bool
    }

    struct Note: Decodable, Equatable, Sendable {
        let text: String
        /// It says that something may be wrong.
        let warns: Bool
    }

    /// The newest shape this app can show truly.
    static let knownVersion = 1

    let event: Change?
    let emails: [Email]
    let reminder: Reminder?
    let missing: Missing?
    let notes: [Note]

    private enum CodingKeys: String, CodingKey { case version, event, emails, reminder, missing, notes }

    /// A shape this app does not know counts as nothing said, and is no reason to fail the read.
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        guard try values.decode(Int.self, forKey: .version) <= Self.knownVersion else {
            event = nil
            emails = []
            reminder = nil
            missing = nil
            notes = []
            return
        }
        event = try values.decodeIfPresent(Change.self, forKey: .event)
        emails = try values.decodeIfPresent([Email].self, forKey: .emails) ?? []
        reminder = try values.decodeIfPresent(Reminder.self, forKey: .reminder)
        missing = try values.decodeIfPresent(Missing.self, forKey: .missing)
        notes = try values.decodeIfPresent([Note].self, forKey: .notes) ?? []
    }
}

/// What an approval shows from `ApprovalAbout`, in words. Every text from outside goes through
/// `ApprovalText`.
struct ApprovalFacts: Equatable, Sendable {
    /// Some values under one title.
    struct Part: Equatable, Identifiable, Sendable {
        let id: String
        let title: String?
        let fields: [ApprovalField]
    }

    /// An email by what its own headers say.
    struct Email: Equatable, Identifiable, Sendable {
        let id: String
        let subject: String
        /// "From Ada <ada@example.com>"
        let sender: String
        let date: String?
    }

    var parts: [Part] = []
    var emails: [Email] = []
    /// What it is about in one line, to stand beside the buttons.
    var name: String?
    /// Whom the gate emails when the payload does not name them. Nil when it is not known.
    var guests: [String]?
    /// The gate's sentences that say something may be wrong, and the others.
    var warnings: [String] = []
    var notes: [String] = []
    /// Why Approve stays off: nobody can tell from an id which event would change or which email
    /// would go.
    var held: String?
    /// That a name could not be found, where that keeps nothing off.
    var missing: String?

    /// As the web app says it.
    static let mayHaveRun = "This may have been done already, before eido was restored from a backup."

    var isEmpty: Bool { parts.isEmpty && emails.isEmpty }

    init(_ prepared: PreparedApproval, clock: ApprovalClock = .device) {
        let about = prepared.about
        if let missing = about?.missing {
            if missing.waits { held = ApprovalText.line(missing.text) } else { self.missing = ApprovalText.line(missing.text) }
        }
        if held == nil, !Self.isNamed(prepared.kind, about) {
            held = prepared.kind == "email.trash"
                ? "eido can't say which email this is." : "eido can't say which event this is."
        }
        warnings = (prepared.mayHaveRun == true ? [Self.mayHaveRun] : []) + Self.warnings(prepared).map(ApprovalText.line)
        guard let about else { return }
        notes = about.notes.filter { !$0.warns }.map { ApprovalText.line($0.text) }
        if let event = about.event { take(event, clock) }
        take(about.emails, clock)
        if let reminder = about.reminder { take(reminder, clock) }
    }

    /// Whether the gate named what a payload names only by id. True for a kind whose payload says it.
    private static func isNamed(_ kind: String, _ about: ApprovalAbout?) -> Bool {
        switch kind {
        case "calendar.edit": about?.event?.now != nil && about?.event?.sent != nil
        case "calendar.delete": about?.event?.now != nil
        case "email.trash": about?.emails.isEmpty == false
        default: true
        }
    }

    /// Whom it reaches, beside the buttons: the payload's own line, unless that could only say
    /// "everyone" and the gate knows who that is.
    func reach(_ content: ApprovalContent) -> String? {
        guard content.reach == ApprovalContent.everyone.line, let guests else { return content.reach }
        guard let first = guests.first else { return nil }
        return "Emails \(first)" + (guests.count > 1 ? " and \(guests.count - 1) more" : "")
    }

    /// The sentences that warn: what the gate says of it now, or else the one in its rationale.
    private static func warnings(_ prepared: PreparedApproval) -> [String] {
        let now = (prepared.about?.notes ?? []).filter(\.warns).map(\.text)
        return now.isEmpty ? [prepared.warning].compactMap { $0 } : now
    }

    /// `rationale` without the sentences that already stand beside the buttons.
    static func rationale(_ prepared: PreparedApproval) -> String? {
        guard let rationale = prepared.rationale else { return nil }
        let said = warnings(prepared) + (prepared.about?.notes ?? []).map(\.text)
        let rest = said.reduce(rationale) { text, sentence in
            text.replacingOccurrences(of: sentence, with: "")
        }
        // Only a text that something was taken out of is put together again.
        guard rest != rationale else { return rationale }
        let words = rest.split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
        return words.isEmpty ? nil : words
    }

    // MARK: - Events

    private mutating func take(_ change: ApprovalAbout.Change, _ clock: ApprovalClock) {
        switch (change.now, change.sent) {
        case (let now?, let sent?):
            name = Self.oneLine(now, clock)
            guests = sent.guests.map(ApprovalText.line)
            var fields = [Self.field("now", "Now", Self.oneLine(now, clock))]
            fields += Self.people("joins", "New guests", change.joins)
            fields += Self.people("leaves", "Taken off", change.leaves)
            parts = [
                Part(id: "now", title: nil, fields: fields),
                Part(
                    id: "sent", title: sent.guests.isEmpty ? "The event after this change" : "What each guest is sent",
                    fields: Self.fields(sent, clock)),
            ]
        case (let now?, nil):
            name = Self.oneLine(now, clock)
            guests = now.guests.map(ApprovalText.line)
            parts = [Part(id: "now", title: nil, fields: Self.fields(now, clock))]
        case (nil, let sent?):
            // The payload says all of a new event but the title its guests get.
            let title = ApprovalText.line(sent.title)
            name = "Guests see: \(title)"
            parts = [Part(id: "sent", title: nil, fields: [Self.field("title", "Guests see", title)])]
        case (nil, nil): break
        }
    }

    private static func field(_ id: String, _ label: String, _ value: String) -> ApprovalField {
        ApprovalField(id: "about.\(id)", label: label, value: value)
    }

    private static func people(_ id: String, _ label: String, _ addresses: [String]?) -> [ApprovalField] {
        guard let addresses, !addresses.isEmpty else { return [] }
        return [field(id, label, addresses.map(ApprovalText.line).joined(separator: "\n"))]
    }

    /// Every part of an event.
    private static func fields(_ event: ApprovalAbout.Event, _ clock: ApprovalClock) -> [ApprovalField] {
        var fields = [
            field("title", "Title", ApprovalText.line(event.title)), field("when", "When", when(event, clock)),
        ]
        if let location = event.location { fields.append(field("location", "Where", ApprovalText.line(location))) }
        fields += people("guests", "Guests", event.guests)
        if let description = event.description {
            var notes = field("description", "Notes", ApprovalText.visible(description))
            notes.isLong = true
            fields.append(notes)
        }
        return fields
    }

    private static func oneLine(_ event: ApprovalAbout.Event, _ clock: ApprovalClock) -> String {
        "\(ApprovalText.line(event.title)), \(when(event, clock))"
    }

    /// The days of an all-day event as written, and otherwise the times here. A time that can't be
    /// read is shown as it was sent.
    private static func when(_ event: ApprovalAbout.Event, _ clock: ApprovalClock) -> String {
        if event.allDay {
            if let first = clock.plainDay(String(event.start.prefix(10))),
               let last = clock.plainDay(String(event.end.prefix(10))) {
                return ApprovalClock.allDay(first, last)
            }
        } else if let from = ISODate.parse(event.start), let to = ISODate.parse(event.end) {
            return clock.span(from, to)
        }
        return "\(ApprovalText.line(event.start)) to \(ApprovalText.line(event.end))"
    }

    // MARK: - Emails and reminders

    private mutating func take(_ found: [ApprovalAbout.Email], _ clock: ApprovalClock) {
        emails = found.map { email in
            Email(
                id: email.id, subject: email.subject.isEmpty ? "No subject" : ApprovalText.line(email.subject),
                sender: email.from.map { "From \(ApprovalText.line($0))" } ?? "Unknown sender",
                date: email.date.flatMap(ISODate.parse).map(clock.moment))
        }
        if let first = emails.first {
            name = first.subject + (emails.count > 1 ? " and \(emails.count - 1) more" : "")
        }
    }

    private mutating func take(_ reminder: ApprovalAbout.Reminder, _ clock: ApprovalClock) {
        let title = reminder.title.isEmpty ? "No title" : ApprovalText.line(reminder.title)
        name = title
        var fields = [Self.field("reminder", "Reminder", title)]
        if !reminder.list.isEmpty { fields.append(Self.field("list", "List", ApprovalText.line(reminder.list))) }
        if let due = reminder.due.flatMap(ISODate.parse) { fields.append(Self.field("due", "Due", clock.moment(due))) }
        parts = [Part(id: "reminder", title: nil, fields: fields)]
    }
}
