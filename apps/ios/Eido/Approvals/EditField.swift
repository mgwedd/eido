import Foundation

/// What one field of the edit form holds.
enum EditValue: Equatable, Sendable {
    /// Text, a choice's id, a local date and time, or a day. See `EditTime`.
    case text(String)
    case list([String])
    case flag(Bool)

    var text: String { if case .text(let text) = self { text } else { "" } }
    var list: [String] { if case .list(let items) = self { items } else { [] } }
    var flag: Bool { if case .flag(let isOn) = self { isOn } else { false } }

    var isBlank: Bool {
        switch self {
        case .text(let text): text.isEmpty
        case .list(let items): items.isEmpty
        case .flag: false
        }
    }
}

/// One thing the owner can change before approving.
struct EditField: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case text, block
        case addresses, tags, checklist
        /// A date and time. Of an all-day event only the date counts.
        case time
        case day
        /// A Things schedule: today, this evening, someday or a day.
        case when
        case flag
        /// The last part of a path. The folder stays.
        case fileName
        case choice(Source)
        /// How eido counts one domain the email goes to.
        case domain
    }

    /// What a choice lists.
    enum Source: Equatable, Sendable {
        case calendars, reminderLists, mailAccounts
        /// The folders of one approved root. The value is a path in it, empty for the root itself.
        case folders(root: String)
    }

    enum Group: Equatable, Sendable { case when, domains }

    /// What the date of an all-day event's start or end stands for.
    enum Bound: Equatable, Sendable { case firstDay, lastDay, dayAfterLast }

    let key: String
    let label: String
    var kind: Kind
    var group: Group?
    /// The payload may leave it out: the form still offers it, empty.
    var isOptional = false
    /// The gate takes it empty.
    var mayBeBlank = false
    /// Only something being added to Things can go to This evening.
    var offersEvening = false
    var bound: Bound?
    /// The most characters it takes, or each item of a list takes, as the gate counts them.
    var limit: Int?
    /// What an empty optional field means: nothing there, or no change.
    var blank = "None"
    /// What the card shows now.
    var initial = EditValue.text("")

    var id: String { key }
    var isFileName: Bool { kind == .fileName || key == "newName" }

    init(
        _ key: String, _ label: String, _ kind: Kind, group: Group? = nil, optional: Bool = false,
        mayBeBlank: Bool = false, evening: Bool = false, bound: Bound? = nil, limit: Int? = nil
    ) {
        self.key = key
        self.label = label
        self.kind = kind
        self.group = group
        isOptional = optional
        self.mayBeBlank = mayBeBlank
        offersEvening = evening
        self.bound = bound
        self.limit = limit
    }
}

/// The forms, by the kind of change. A kind that is not here has no form, so it offers no Edit.
enum EditForms {
    static let allDayKey = "allDay"

    static let all: [String: [EditField]] = [
        "email.send": [
            EditField("from", "From", .choice(.mailAccounts)), to, cc, bcc, subject, message,
        ],
        "email.reply": [to, message],
        "email.draft": [to, cc, bcc, subject, message],
        "email.forward": [to, EditField("note", "Note", .block, optional: true, limit: 20_000)],
        "calendar.create": invitation,
        "calendar.edit": invitation,
        "apple.event_create": appleEvent,
        "apple.event_update": appleEvent,
        "apple.reminder_create": [
            title(200),
            EditField("due", "Due", .time, optional: true),
            EditField("listId", "List", .choice(.reminderLists)),
            notes,
        ],
        "file.create": [
            EditField("path", "File name", .fileName, limit: 255),
            EditField("content", "Content", .block, mayBeBlank: true, limit: 20_000),
        ],
        "file.rename": [EditField("newName", "New name", .text, limit: 255)],
        // The root comes from the payload.
        "file.move": [EditField("toPath", "Folder", .choice(.folders(root: "")))],
        "things.add_todo": [
            title(500, optional: true), notes, when(evening: true), deadline, tags,
            EditField("checklist", "Checklist", .checklist, optional: true, limit: 500),
        ],
        "things.add_project": [title(500), notes, when(evening: true), deadline, tags, line("area", "Area")],
        "things.schedule_todo": [when(optional: false)],
        "things.update_todo": todoChange,
    ]

    private static let to = EditField("to", "To", .addresses, limit: 320)
    private static let cc = EditField("cc", "Cc", .addresses, optional: true, limit: 320)
    private static let bcc = EditField("bcc", "Bcc", .addresses, optional: true, limit: 320)
    private static let subject = EditField("subject", "Subject", .text, mayBeBlank: true, limit: 200)
    private static let message = EditField("body", "Message", .block, limit: 20_000)
    private static let notes = EditField("notes", "Notes", .block, optional: true, limit: 20_000)
    private static let deadline = EditField("deadline", "Deadline", .day, optional: true)
    private static let tags = EditField("tags", "Tags", .tags, optional: true, limit: 100)

    /// An invitation's last day is written as it is.
    private static let invitation: [EditField] = [
        EditField("start", "Starts", .time, group: .when, bound: .firstDay),
        EditField("end", "Ends", .time, group: .when, bound: .lastDay),
        EditField("guests", "Attendees", .addresses, limit: 320),
        EditField("description", "Notes", .block, limit: 20_000),
    ]

    /// Apple's end date is the day after the last one.
    private static let appleEvent: [EditField] = [
        title(200),
        EditField("start", "Starts", .time, group: .when, bound: .firstDay),
        EditField("end", "Ends", .time, group: .when, bound: .dayAfterLast),
        EditField(allDayKey, "All day", .flag),
        EditField("calendarId", "Calendar", .choice(.calendars)),
        EditField("location", "Location", .text, optional: true, limit: 500),
        notes,
    ]

    /// What is left out of a change to a to-do stays as it is in Things.
    private static let todoChange: [EditField] = [
        title(500, optional: true), notes, when(), deadline, tags, line("list", "List"),
        line("project", "Project"), line("area", "Area"),
    ].map { field in
        var field = field
        field.blank = "Leave as it is"
        return field
    }

    private static func title(_ limit: Int, optional: Bool = false) -> EditField {
        EditField("title", "Title", .text, optional: optional, limit: limit)
    }

    private static func line(_ key: String, _ label: String) -> EditField {
        EditField(key, label, .text, optional: true, limit: 200)
    }

    private static func when(optional: Bool = true, evening: Bool = false) -> EditField {
        EditField("when", "When", .when, optional: optional, evening: evening)
    }
}
