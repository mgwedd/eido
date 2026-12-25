import Foundation

/// What the Mac knows around a proposal: names for ids, the email it answers, the day it falls on.
/// None of it is part of what is approved, so each read can fail and leave the approval whole.
enum ApprovalReads {
    // MARK: Names

    struct Target: Decodable, Equatable, Sendable {
        let id: String
        let title: String
    }

    private struct TodoList: Decodable { let todos: [ApprovalTodo] }
    private struct TargetList: Decodable {
        let calendars: [Target]
        let reminderLists: [Target]
    }

    /// The most ids core answers in one request.
    static let maxTodos = 100

    static func todos(_ ids: [String], core: CoreClient) async throws -> [String: ApprovalTodo] {
        guard !ids.isEmpty else { return [:] }
        let list = ids.prefix(maxTodos).map(CoreClient.encode).joined(separator: ",")
        let found: TodoList = try await core.api.get("/api/core/things/todos?ids=\(list)")
        return Dictionary(found.todos.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    /// `documentIds` are what the proposals were made from. An email among them can be named.
    static func names(
        for contents: [ApprovalContent], documentIds: [String], core: CoreClient
    ) async -> ApprovalNames {
        var names = ApprovalNames()
        names.todos = (try? await todos(contents.compactMap(\.todoId), core: core)) ?? [:]
        let fields = contents.flatMap(\.fields)
        let named = fields.compactMap(\.named)
        if named.contains(.calendar) || named.contains(.reminderList) {
            let targets: TargetList? = try? await core.api.get("/api/core/apple/targets")
            for target in targets?.calendars ?? [] { names.calendars[target.id] = target.title }
            for target in targets?.reminderLists ?? [] { names.reminderLists[target.id] = target.title }
        }
        let messages = fields.filter { $0.named == .messages }.flatMap(\.lines)
        if !messages.isEmpty {
            if !documentIds.isEmpty {
                names.mail = (try? await mail(Set(messages), among: documentIds, core: core)) ?? [:]
            }
            names.isMailUnnamed = names.mail.isEmpty
        }
        return names
    }

    // MARK: Documents

    struct Source: Decodable, Equatable, Identifiable, Sendable {
        let sha256: String
        let name: String?
        /// What the document is called where it came from. For an email, its message id there.
        let sourceRef: String
        let mime: String
        var id: String { sha256 }
    }

    private struct SourceList: Decodable { let documents: [Source] }

    /// The documents a proposal was made from. One that is gone is left out.
    static func sources(_ ids: [String], core: CoreClient) async throws -> [Source] {
        let list = ids.map(CoreClient.encode).joined(separator: ",")
        let found: SourceList = try await core.api.get("/api/core/documents?ids=\(list)&limit=200")
        return found.documents
    }

    // MARK: Emails by their id

    struct Mail: Equatable, Sendable {
        let subject: String
        /// Nil when it was not read.
        let sender: String?
    }

    /// Finding a sender reads a whole conversation, so only this many are looked up.
    static let mostSenders = 10

    /// The emails with these message ids, by id. Core finds an email by its document, so only those
    /// the proposal was made from can be named.
    private static func mail(
        _ messageIds: Set<String>, among documentIds: [String], core: CoreClient
    ) async throws -> [String: Mail] {
        var found: [String: Mail] = [:]
        for source in try await sources(documentIds, core: core) where source.mime == "message/rfc822" {
            let id = ApprovalText.line(source.sourceRef)
            guard messageIds.contains(id) else { continue }
            let sender = found.count < mostSenders ? (try? await original(source.sha256, core: core))?.sender : nil
            let subject = source.name ?? ""
            found[id] = Mail(subject: subject.isEmpty ? "No subject" : ApprovalText.line(subject), sender: sender)
        }
        return found
    }

    // MARK: The original email

    struct Original: Equatable, Sendable {
        let subject: String?
        let sender: String
        let date: Date?
        let text: String
        /// The end of the text was left out by the Mac.
        let isCut: Bool
        let attachments: [String]
        /// Signs of phishing, as core names them.
        let signs: [String]
    }

    private struct Thread: Decodable {
        struct Party: Decodable {
            let name: String?
            let address: String?
        }
        struct Attachment: Decodable { let name: String }
        struct Sign: Decodable { let kind: String }
        struct Message: Decodable {
            let documentId: String
            let sender: Party
            let date: String?
            let text: String
            let textCut: Bool
            let attachments: [Attachment]
            let signals: [Sign]
        }
        let subject: String?
        let messages: [Message]
    }

    /// The very message a reply or a forward names, out of its thread.
    static func original(_ documentId: String, core: CoreClient) async throws -> Original {
        let thread: Thread = try await core.api.get("/api/core/mail/thread?doc=\(CoreClient.encode(documentId))")
        guard let message = thread.messages.first(where: { $0.documentId == documentId }) else {
            throw APIError.invalidResponse
        }
        let who = [message.sender.name, message.sender.address.map { "<\($0)>" }].compactMap { $0 }
        return Original(
            subject: thread.subject.map(ApprovalText.line),
            sender: who.isEmpty ? "Unknown sender" : ApprovalText.line(who.joined(separator: " ")),
            date: message.date.flatMap(ISODate.parse), text: ApprovalText.visible(message.text),
            isCut: message.textCut, attachments: message.attachments.map { ApprovalText.line($0.name) },
            signs: message.signals.map(\.kind))
    }

    // MARK: The day

    struct DayEvent: Decodable, Equatable, Identifiable, Sendable {
        let id: String
        let title: String
        let start: String
        let end: String
        let allDay: Bool
    }

    struct DayEvents: Equatable, Sendable {
        let events: [DayEvent]
        /// Why these may be old or incomplete, or nil when the calendar could be read in full.
        let caution: String?
    }

    private struct DayAnswer: Decodable {
        let timezone: String
        let date: String
        let appleCalendarAvailable: Bool
        let unavailableCause: String?
        let events: [DayEvent]
    }

    /// The Apple Calendar events on the days of `event`, or nil when the Mac answered for another day
    /// or for a time zone whose days are not these.
    static func events(
        around event: ApprovalEvent, clock: ApprovalClock, core: CoreClient
    ) async throws -> DayEvents? {
        let zone = CoreClient.encode(clock.timeZone.identifier)
        let offset = clock.timeZone.secondsFromGMT(for: event.start)
        var events: [DayEvent] = []
        var caution: String?
        for day in ApprovalDay.days(of: event, clock: clock).keys {
            let answer: DayAnswer = try await core.api.get(
                "/api/core/today/events?timezone=\(zone)&day=\(CoreClient.encode(day))")
            guard answer.date == day, let answered = TimeZone(identifier: answer.timezone),
                  answered.secondsFromGMT(for: event.start) == offset else { return nil }
            if !answer.appleCalendarAvailable, caution == nil { caution = ApprovalDay.caution(answer.unavailableCause) }
            // An event that lasts into the next day is in both answers.
            for found in answer.events where !events.contains(found) { events.append(found) }
        }
        return DayEvents(events: events, caution: caution)
    }
}

/// Names the Mac has for the ids in a proposal.
struct ApprovalNames: Equatable, Sendable {
    var todos: [String: ApprovalTodo] = [:]
    var calendars: [String: String] = [:]
    var reminderLists: [String: String] = [:]
    /// By message id.
    var mail: [String: ApprovalReads.Mail] = [:]
    /// The emails were looked for, and none of them could be named.
    var isMailUnnamed = false

    /// The same without the emails, where the gate already says what they are or that it can't.
    func unless(_ facts: ApprovalFacts?) -> ApprovalNames {
        guard let facts, !facts.emails.isEmpty || facts.held != nil || facts.missing != nil else { return self }
        var names = self
        names.mail = [:]
        names.isMailUnnamed = false
        return names
    }

    func name(of field: ApprovalField) -> String? {
        let name: String? = switch field.named {
        case .todo: todos[field.value]?.title
        case .calendar: calendars[field.value]
        case .reminderList: reminderLists[field.value]
        case .messages, nil: nil
        }
        guard let name, !name.isEmpty else { return nil }
        return ApprovalText.line(name)
    }
}
