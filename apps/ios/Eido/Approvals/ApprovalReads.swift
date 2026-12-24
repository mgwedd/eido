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

    static func names(for contents: [ApprovalContent], core: CoreClient) async -> ApprovalNames {
        var names = ApprovalNames()
        names.todos = (try? await todos(contents.compactMap(\.todoId), core: core)) ?? [:]
        let named = contents.flatMap(\.fields).compactMap(\.named)
        if named.contains(.calendar) || named.contains(.reminderList) {
            let targets: TargetList? = try? await core.api.get("/api/core/apple/targets")
            for target in targets?.calendars ?? [] { names.calendars[target.id] = target.title }
            for target in targets?.reminderLists ?? [] { names.reminderLists[target.id] = target.title }
        }
        return names
    }

    // MARK: Documents

    struct Source: Decodable, Equatable, Identifiable, Sendable {
        let sha256: String
        let name: String?
        var id: String { sha256 }
    }

    private struct SourceList: Decodable { let documents: [Source] }

    /// The documents a proposal was made from. One that is gone is left out.
    static func sources(_ ids: [String], core: CoreClient) async throws -> [Source] {
        let list = ids.map(CoreClient.encode).joined(separator: ",")
        let found: SourceList = try await core.api.get("/api/core/documents?ids=\(list)&limit=200")
        return found.documents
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
            subject: thread.subject.map(ApprovalText.visible),
            sender: who.isEmpty ? "Unknown sender" : ApprovalText.visible(who.joined(separator: " ")),
            date: message.date.flatMap(ISODate.parse), text: ApprovalText.visible(message.text),
            isCut: message.textCut, attachments: message.attachments.map { ApprovalText.visible($0.name) },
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
        /// Apple Calendar can't be read right now, so these may be old.
        let isStale: Bool
    }

    private struct DayAnswer: Decodable {
        let date: String
        let appleCalendarAvailable: Bool
        let events: [DayEvent]
    }

    /// The Apple Calendar events of `day`, or nil when the Mac answered for another day.
    static func events(on day: String, timeZone: TimeZone, core: CoreClient) async throws -> DayEvents? {
        let zone = CoreClient.encode(timeZone.identifier)
        let answer: DayAnswer = try await core.api.get(
            "/api/core/today/events?timezone=\(zone)&day=\(CoreClient.encode(day))")
        guard answer.date == day else { return nil }
        return DayEvents(events: answer.events, isStale: !answer.appleCalendarAvailable)
    }
}

/// Names the Mac has for the ids in a proposal.
struct ApprovalNames: Equatable, Sendable {
    var todos: [String: ApprovalTodo] = [:]
    var calendars: [String: String] = [:]
    var reminderLists: [String: String] = [:]

    func name(of field: ApprovalField) -> String? {
        let name: String? = switch field.named {
        case .todo: todos[field.value]?.title
        case .calendar: calendars[field.value]
        case .reminderList: reminderLists[field.value]
        case nil: nil
        }
        guard let name, !name.isEmpty else { return nil }
        return ApprovalText.visible(name)
    }
}
