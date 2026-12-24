import Foundation

/// The fixed words for each kind of proposal. The source and the action are the web app's.
enum ApprovalWords {
    struct Kind: Sendable {
        let source: String
        let action: String
        /// The screen's title.
        let question: String
        /// The button that approves it.
        let button: String
    }

    private static let kinds: [String: Kind] = [
        "email.draft": Kind(source: "Email", action: "Save draft", question: "Save this draft?", button: "Save draft"),
        "email.label": Kind(source: "Email", action: "Label", question: "Change these labels?", button: "Change labels"),
        "email.archive": Kind(source: "Email", action: "Archive", question: "Archive this email?", button: "Archive"),
        "email.markRead": Kind(source: "Email", action: "Mark read", question: "Change the read mark?", button: "Change mark"),
        "email.send": Kind(source: "Email", action: "Send", question: "Send this email?", button: "Send"),
        "email.reply": Kind(source: "Email", action: "Reply", question: "Send this reply?", button: "Send"),
        "email.forward": Kind(source: "Email", action: "Forward", question: "Forward this email?", button: "Forward"),
        "email.trash": Kind(source: "Email", action: "Move to trash", question: "Move this to the trash?", button: "Move to trash"),
        "email.untrash": Kind(source: "Email", action: "Restore from trash", question: "Restore this email?", button: "Restore"),
        "calendar.create": Kind(source: "Calendar", action: "Send invitation", question: "Send this invitation?", button: "Send"),
        "calendar.edit": Kind(source: "Calendar", action: "Change event", question: "Change this event?", button: "Send change"),
        "calendar.delete": Kind(source: "Calendar", action: "Cancel event", question: "Cancel this event?", button: "Send cancellation"),
        "reminder.create": Kind(source: "Reminders", action: "Create reminder", question: "Add this reminder?", button: "Add"),
        "apple.event_create": Kind(source: "Apple Calendar", action: "Create event", question: "Add this event?", button: "Add"),
        "apple.event_update": Kind(source: "Apple Calendar", action: "Change event", question: "Change this event?", button: "Change event"),
        "apple.reminder_create": Kind(source: "Apple Reminders", action: "Create reminder", question: "Add this reminder?", button: "Add"),
        "apple.reminder_complete": Kind(source: "Apple Reminders", action: "Complete reminder", question: "Complete this reminder?", button: "Complete"),
        "things.add_todo": Kind(source: "Things", action: "Add a to-do", question: "Add this to-do?", button: "Add"),
        "things.update_todo": Kind(source: "Things", action: "Change a to-do", question: "Change this to-do?", button: "Change to-do"),
        "things.schedule_todo": Kind(source: "Things", action: "Schedule a to-do", question: "Schedule this to-do?", button: "Schedule"),
        "things.complete_todo": Kind(source: "Things", action: "Complete a to-do", question: "Complete this to-do?", button: "Complete"),
        "things.cancel_todo": Kind(source: "Things", action: "Cancel a to-do", question: "Cancel this to-do?", button: "Cancel to-do"),
        "things.add_project": Kind(source: "Things", action: "Add a project", question: "Add this project?", button: "Add"),
        "file.create": Kind(source: "Files", action: "Create file", question: "Create this file?", button: "Create"),
        "file.rename": Kind(source: "Files", action: "Rename file", question: "Rename this file?", button: "Rename"),
        "file.move": Kind(source: "Files", action: "Move file", question: "Move this file?", button: "Move"),
        "file.delete": Kind(source: "Files", action: "Move file to trash", question: "Move this file to the trash?", button: "Move to trash"),
        "messages.send": Kind(source: "Messages", action: "Send message", question: "Send this message?", button: "Send"),
        "confirm.field": Kind(source: "Extraction", action: "Confirm field", question: "Is this right?", button: "Confirm"),
    ]

    /// "Complete a to-do". An unknown kind as it was sent.
    static func action(_ kind: String) -> String { kinds[kind]?.action ?? ApprovalText.line(kind) }

    /// "Email \u{00B7} Send". An unknown kind as it was sent.
    static func describe(_ kind: String) -> String {
        kinds[kind].map { "\($0.source) \u{00B7} \($0.action)" } ?? ApprovalText.line(kind)
    }

    static func question(_ kind: String) -> String { kinds[kind]?.question ?? "Approve this?" }
    static func button(_ kind: String) -> String { kinds[kind]?.button ?? "Approve" }

    /// Kinds whose approval makes something leave for another person.
    static func isSend(_ kind: String) -> Bool { sends.contains(kind) }
    private static let sends: Set<String> = [
        "email.send", "email.reply", "email.forward", "messages.send",
        "calendar.create", "calendar.edit", "calendar.delete",
    ]

    /// Kinds that send an email, whose Sent folder says whether an unknown one went out.
    static func isEmailSend(_ kind: String) -> Bool {
        kind == "email.send" || kind == "email.reply" || kind == "email.forward"
    }

    /// The label of one field. A field this app does not know keeps its own name.
    static func label(_ kind: String, _ key: String) -> String {
        if key == "id" {
            if kind.hasPrefix("things.") { return "To-do ID" }
            if kind == "apple.event_update" { return "Event ID" }
            if kind == "apple.reminder_complete" { return "Reminder ID" }
        }
        if key == "text", kind.hasPrefix("things.") { return "To-do" }
        return labels[key] ?? ApprovalText.line(key)
    }

    private static let labels: [String: String] = [
        "to": "To", "cc": "Cc", "bcc": "Bcc", "subject": "Subject", "body": "Message", "note": "Note",
        "start": "Starts", "end": "Ends", "allDay": "All day", "entity": "Calendar", "calendarId": "Calendar",
        "listId": "List", "modifiedAt": "Last changed", "category": "Category", "location": "Where",
        "description": "Notes", "guests": "Guests", "title": "Title", "due": "Due", "notes": "Notes",
        "list": "List", "root": "Folder", "path": "Path", "toPath": "Move to", "newName": "New name",
        "content": "Content", "messageIds": "Messages", "messageId": "Message",
        "inReplyToMessageId": "Replies to message", "draftId": "Saved draft", "add": "Add labels",
        "remove": "Remove labels", "read": "Mark as read", "replyAll": "Reply to all", "eventUid": "Event",
        "conversation": "Conversation", "service": "Service", "text": "Message", "when": "When",
        "deadline": "Deadline", "tags": "Tags", "checklist": "Checklist", "project": "Project", "area": "Area",
        "sourceIntentId": "Undoes action", "priorLabels": "Labels to restore",
    ]

    /// The mail account's service, or a connector's name as the web app shows it.
    static func connector(_ name: String) -> String { connectors[name] ?? ApprovalText.line(name) }

    private static let connectors: [String: String] = [
        "gmail": "Gmail", "proton-mail": "Proton Mail", "drive": "Drive",
        "proton-calendar": "Proton Calendar (invitations via Bridge)", "simplefin": "SimpleFIN",
        "files": "Local folders", "things": "Things", "apple-eventkit": "Apple Calendar & Reminders",
        "messages": "Messages",
    ]

    /// How a kind of hidden instruction is called. One this app does not know keeps its own name.
    static func flagReason(_ reason: String) -> String {
        switch reason {
        case "fence-tag": "Forged fence tag"
        case "template-marker": "Template marker"
        case "boundary-confusion": "A line that fakes where the text ends"
        case "hidden-characters": "Hidden characters"
        default: ApprovalText.line(reason)
        }
    }

    static func phishingSign(_ kind: String) -> String {
        switch kind {
        case "spf_fail": "Sender failed SPF"
        case "dkim_fail": "Sender failed DKIM"
        case "dmarc_fail": "Sender failed DMARC"
        case "display_name_address": "Display name shows another address"
        case "reply_to_domain": "Reply-To is on another domain"
        case "punycode_domain": "Sender domain is punycode"
        case "mixed_script_domain": "Sender domain mixes scripts"
        case "lookalike_domain": "Sender domain looks like one you write to"
        case "link_mismatch": "A link's text shows another domain"
        default: ApprovalText.line(kind)
        }
    }

    /// What someone turning a proposal down can say about why.
    static func reason(_ reason: RejectReason) -> String {
        switch reason {
        case .wrongRecipient: "Wrong recipient"
        case .wrongContent: "Wrong content"
        case .wrongTone: "Wrong tone"
        case .wrongTime: "Wrong time"
        case .notNeeded: "Not needed"
        case .other: "Other"
        }
    }

    /// How an approved write ended.
    static func outcome(_ execution: DecisionResult.Execution, kind: String) -> String {
        switch execution {
        case .executed: isEmailSend(kind) || kind == "messages.send" ? "Sent." : "Done."
        case .refused: isSend(kind) ? "Eido refused it. Nothing was sent." : "Eido refused it. Nothing was changed."
        case .running: "Approved and still running. If it does not finish, What eido did says so."
        case .failed: "It did not go through. What eido did says why and what to do."
        case .unknown:
            isEmailSend(kind)
                ? "Approved, but eido can't tell whether the email was sent. Look in Sent before you try again."
                : "Eido can't tell whether this went through. Check where it was going. Eido won't do it again."
        }
    }
}
