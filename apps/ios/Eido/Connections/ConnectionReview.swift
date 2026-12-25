import Foundation

/// The tools of eido's own connections, in plain words. A tool that is not here is shown with the
/// name it was sent with, so nothing unknown gets a friendly name.
enum ToolWords {
    private static let known: [String: String] = [
        "mail_search": "Search mail", "mail_thread": "Read whole conversations", "mail_get": "Read an email",
        "attachment_text": "Read attachments", "draft_create": "Save drafts", "label": "Label mail",
        "archive": "Archive mail", "mark_read": "Mark mail as read", "send": "Send email", "reply": "Reply to email",
        "forward": "Forward email", "trash": "Move mail to the trash", "restore_trash": "Take mail out of the trash",
        "drive_list_files": "List files", "drive_search_files": "Search files", "drive_get_file_text": "Read files",
        "files_search": "Search files", "file_read_text": "Read files", "file_read_pdf_text": "Read PDFs",
        "file_create": "Create files", "file_rename": "Rename files", "file_move": "Move files",
        "file_delete": "Delete files",
        "event_create": "Create events", "event_update": "Change events", "event_delete": "Delete events",
        "create_event": "Create events", "update_event": "Change events", "list_events": "Read events",
        "list_calendars": "List calendars", "list_reminder_lists": "List reminder lists",
        "list_reminders": "Read reminders", "create_reminder": "Add reminders",
        "complete_reminder": "Complete reminders",
        "listAccounts": "List accounts", "listTransactions": "Read transactions",
        "list_conversations": "List conversations", "sync_messages": "Read messages",
        "send_message": "Send messages",
        "list_todos": "Read to-dos", "get_todo": "Read a to-do", "list_deadline": "Read deadlines",
        "list_projects": "Read projects", "get_project": "Read a project", "list_areas": "Read areas",
        "list_tags": "Read tags", "add_todo": "Add to-dos", "update_todo": "Change to-dos",
        "schedule_todo": "Schedule to-dos", "complete_todo": "Complete to-dos", "cancel_todo": "Cancel to-dos",
        "add_project": "Add projects",
    ]

    /// "Read files" for one eido knows, and the name itself for one it does not.
    static func plain(_ tool: String) -> String { known[tool] ?? tool }
}

/// One line of what a connection could do before, can do now, or no longer can.
struct ChangeLine: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    /// What the owner should know about it, such as "Changes things, asks you first".
    let detail: String?
}

/// The new rules of one connection, checked on this iPhone against the change on screen, ready
/// for Face ID. A port of `connector-repin.ts`.
struct ConnectionReview: Equatable, Sendable {
    let connector: String
    let control: CheckedControl
    /// Paused until it is allowed. False for a connection that still runs on its old rules.
    let isPaused: Bool
    let kept: [ChangeLine]
    let new: [ChangeLine]
    let gone: [ChangeLine]
    /// Where a paused connection may go and what it signs in for, listed from the rules themselves
    /// where the gate named only the tools that changed. Empty when it listed all that differs.
    let places: [ChangeLine]
    /// The gate listed all that differs. Otherwise only the names of the tools are known.
    let isWhole: Bool

    /// The change the gate reports for a connection, as the owner sees it.
    struct Change: Equatable, Sendable {
        let added: [String]
        let removed: [String]
        /// The rules that the lists describe, when they hold every line that differs. Not set when a
        /// paused connection's lists are only the names of its tools.
        let payloadHash: String?
        let isPaused: Bool

        init?(_ connector: Connector) {
            isPaused = connector.pausedByChange != nil
            if let update = connector.difference {
                let lines = ManifestFacts.changes(added: update.added, removed: update.removed)
                added = lines.added
                removed = lines.removed
                payloadHash = update.manifestHash
            } else if let drift = connector.pausedByChange {
                added = drift.added
                removed = drift.removed
                payloadHash = nil
            } else {
                return nil
            }
        }

        /// True when `rules` are this connection's, hold everything that is new, and nothing that is gone.
        func describes(_ rules: JSONValue, of connector: String) -> Bool {
            guard rules["name"]?.string == connector, let facts = ManifestFacts.of(rules),
                  let allowed = payloadHash == nil ? ConnectionReview.tools(rules) : facts
            else { return false }
            return added.allSatisfy { allowed.contains($0) } && !removed.contains { allowed.contains($0) }
        }
    }

    /// Said when neither list has a line. Only a gate that listed all that differs can say that
    /// nothing it may do does.
    var unchanged: String {
        isWhole
            ? "Nothing it can do changed, only its version or its description."
            : "The names of its tools are the same. Your Mac doesn't say what else changed, so read all of it below."
    }

    static func path(_ connector: String) -> String {
        "/api/gate/connector-settings/\(CoreClient.encode(connector))/repin"
    }

    static func expected(_ change: Change, of connector: String) -> ExpectedControl {
        ExpectedControl(
            purpose: "manifest.pin", target: connector, payloadHash: change.payloadHash,
            allows: { change.describes($0, of: connector) })
    }

    init(connector: String, change: Change, control: CheckedControl) {
        self.connector = connector
        self.control = control
        isPaused = change.isPaused
        isWhole = change.payloadHash != nil
        let operations = control.payload["operations"]?.items ?? []
        let isNew = Set(change.added)
        // What stays is signed too, so what it does and when eido asks is shown with it.
        kept = operations.compactMap { operation in
            guard let name = operation["name"]?.string, !isNew.contains(name) else { return nil }
            return Self.line(name, operation: operation)
        }
        new = change.added.map { line in
            Self.line(line, operation: operations.first { $0["name"]?.string == line })
        }
        gone = change.removed.map { Self.line($0, operation: nil) }
        var listed: Set<String> = []
        places = (isWhole ? [] : ManifestFacts.places(control.payload) ?? [])
            .filter { listed.insert($0).inserted }.map { Self.line($0, operation: nil) }
    }

    /// The names of the tools in a connection's rules. Nil when they are not rules.
    static func tools(_ rules: JSONValue) -> Set<String>? {
        guard let operations = rules["operations"]?.items else { return nil }
        let names = operations.compactMap { $0["name"]?.string }
        return names.count == operations.count ? Set(names) : nil
    }

    private static func line(_ line: String, operation: JSONValue?) -> ChangeLine {
        if let operation { return ChangeLine(id: line, title: tool(line), detail: effect(operation)) }
        guard let colon = line.range(of: ": ") else { return ChangeLine(id: line, title: tool(line), detail: nil) }
        let subject = String(line[..<colon.lowerBound])
        let title = switch subject {
        case "network": "What it can reach"
        case "sign-in": "What it signs in for"
        default: tool(subject)
        }
        return ChangeLine(id: line, title: title, detail: ApprovalText.line(String(line[colon.upperBound...])))
    }

    private static func tool(_ name: String) -> String { ApprovalText.line(ToolWords.plain(name)) }

    /// What a tool does and when eido may use it, from the rules that are signed.
    static func effect(_ operation: JSONValue) -> String {
        let does = operation["effect"]?.string == "read" ? "Only reads" : "Changes things"
        let undo = operation["reversibility"]?.string == "irreversible" ? ", can't be undone" : ""
        let asks = switch operation["defaultTier"]?.string {
        case "auto": operation["effect"]?.string == "read" ? "" : ", without asking you"
        case "forbidden": ", not allowed"
        default: ", asks you first"
        }
        return does + undo + asks
    }
}

/// `{connector, manifestHash}`: the rules that now hold.
struct RepinAnswer: Decodable, Equatable, Sendable {
    let connector: String
    let manifestHash: String
}

extension ControlApproval {
    /// Prepares the new rules and checks that they are exactly the change on screen.
    func review(_ connector: Connector) async throws -> ConnectionReview {
        guard let change = ConnectionReview.Change(connector) else { throw ControlProblem.refused("not_found") }
        let control = try await prepare(
            ConnectionReview.path(connector.name),
            expected: ConnectionReview.expected(change, of: connector.name))
        return ConnectionReview(connector: connector.name, change: change, control: control)
    }

    /// Face ID over the reviewed rules. Throws `unconfirmed` unless the gate says those very rules hold.
    func allow(_ review: ConnectionReview) async throws {
        let answer: RepinAnswer = try await submit(
            review.control, to: "\(ConnectionReview.path(review.connector))/decision",
            reason: "Allow the change to \(KnownConnector.of(review.connector).name)", body: { $0 })
        guard answer.connector == review.connector, answer.manifestHash == review.control.payloadHash else {
            throw ControlProblem.unconfirmed
        }
    }
}
