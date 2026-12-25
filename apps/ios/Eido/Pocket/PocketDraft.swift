import Foundation

/// Something the owner wrote on this iPhone away from the Mac. Core proposes it when the Mac is back,
/// and it then waits for a yes like any other proposal.
enum PocketDraft: Codable, Equatable, Sendable {
    case reply(Reply)
    case email(Email)
    case todo(Todo)
    case event(Event)

    /// An answer to an email or a text of the copy.
    struct Reply: Codable, Equatable, Sendable {
        /// `PocketArea.email` or `.texts`, with the source and ref of the item it answers.
        let area: PocketArea
        let source: String
        let ref: String
        /// What it answers, for the outbox to show. It is not sent.
        let about: String?
        /// The newest thing of that conversation in the copy (`PocketLibrary.newest`). With it the Mac can
        /// say that more was written since.
        let newest: String?
        var body: String

        init(to row: PocketRow, newest: PocketRow?, body: String) {
            area = row.area
            source = row.source
            ref = row.ref
            about = row.title ?? row.who
            self.newest = newest?.ref
            self.body = body
        }
    }

    struct Email: Codable, Equatable, Sendable {
        var to: [String]
        var cc: [String] = []
        var subject: String
        var body: String
    }

    struct Todo: Codable, Equatable, Sendable {
        /// When Things shows it.
        enum When: Codable, Equatable, Sendable {
            case today, evening, anytime, someday
            case day(Date)
        }

        var title: String
        var notes: String?
        var when: When?
        var deadline: Date?
    }

    struct Event: Codable, Equatable, Sendable {
        var title: String
        /// Of an all-day event, any time on its first day.
        var start: Date
        /// Of an all-day event, any time on its last day.
        var end: Date
        var isAllDay = false
        var location: String?
        var notes: String?
    }
}

extension PocketDraft {
    /// Whether core takes it as it is (`CorePocketDraft`): what it needs is there, and nothing is longer
    /// than it may be. One that is not is never put in the outbox.
    var isComplete: Bool {
        func fits(_ text: String?, _ most: Int) -> Bool { text.map { !$0.isEmpty && $0.unicodeScalars.count <= most } ?? true }
        let longest = 20_000
        switch self {
        case .reply(let reply):
            return [.email, .texts].contains(reply.area) && fits(reply.source, 100) && fits(reply.ref, 1024)
                && fits(reply.body, longest)
        case .email(let email):
            let people = email.to + email.cc
            return (1...50).contains(email.to.count) && email.cc.count <= 50
                && people.allSatisfy { (3...320).contains($0.unicodeScalars.count) && $0.contains("@") }
                && email.subject.unicodeScalars.count <= 200 && fits(email.body, longest)
        case .todo(let todo):
            return fits(todo.title, 500) && fits(todo.notes, longest)
        case .event(let event):
            return fits(event.title, 200) && fits(event.location, 500) && fits(event.notes, longest)
                && (event.isAllDay ? event.start <= event.end : event.start < event.end)
        }
    }

    /// The body of `POST /api/core/pocket/drafts`. `id` stays the same each time it is sent, so core
    /// answers a repeat with the proposal it made the first time.
    func body(id: String, writtenAt: Date, pick: String?, calendar: Calendar = .current) -> JSONValue {
        var fields: [String: JSONValue] = ["id": .string(id), "writtenAt": .string(Self.stamp(writtenAt))]
        // A reply goes out where the message came in, so there is nothing to pick.
        if case .reply = self {} else { fields["pick"] = Self.text(pick) }
        switch self {
        case .reply(let reply):
            fields["kind"] = "reply"
            fields["area"] = .string(reply.area.rawValue)
            fields["source"] = .string(reply.source)
            fields["ref"] = .string(reply.ref)
            if let newest = reply.newest { fields["newest"] = ["ref": .string(newest)] }
            fields["body"] = .string(reply.body)
        case .email(let email):
            fields["kind"] = "email"
            fields["to"] = .array(email.to.map { .string($0) })
            if !email.cc.isEmpty { fields["cc"] = .array(email.cc.map { .string($0) }) }
            fields["subject"] = .string(email.subject)
            fields["body"] = .string(email.body)
        case .todo(let todo):
            fields["kind"] = "todo"
            fields["title"] = .string(todo.title)
            fields["notes"] = Self.text(todo.notes)
            fields["when"] = Self.text(todo.when.map { Self.when($0, calendar) })
            fields["deadline"] = Self.text(todo.deadline.map { Self.day($0, calendar) })
        case .event(let event):
            fields["kind"] = "event"
            fields["title"] = .string(event.title)
            fields["allDay"] = .bool(event.isAllDay)
            fields["location"] = Self.text(event.location)
            fields["notes"] = Self.text(event.notes)
            if event.isAllDay {
                // Only the days count, and the end is the day after the last.
                let after = calendar.date(byAdding: .day, value: 1, to: event.end) ?? event.end
                fields["start"] = .string(Self.day(event.start, calendar) + "T00:00:00Z")
                fields["end"] = .string(Self.day(after, calendar) + "T00:00:00Z")
            } else {
                fields["start"] = .string(Self.stamp(event.start))
                fields["end"] = .string(Self.stamp(event.end))
            }
        }
        return .object(fields)
    }

    private static func text(_ value: String?) -> JSONValue? { value.map { .string($0) } }

    private static func stamp(_ date: Date) -> String { date.formatted(.iso8601) }

    /// `2026-12-24`, the day it is here.
    private static func day(_ date: Date, _ calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    private static func when(_ when: Todo.When, _ calendar: Calendar) -> String {
        switch when {
        case .today: "today"
        case .evening: "evening"
        case .anytime: "anytime"
        case .someday: "someday"
        case .day(let date): day(date, calendar)
        }
    }
}

/// What core made of a draft (`CorePocketDraftResult`).
struct PocketDraftResult: Decodable, Equatable, Sendable {
    let id: String
    /// `proposed`, `needs_choice` or `refused`.
    let status: String
    let intentId: String?
    let state: String?
    let target: String?
    let options: [ProposalResult.Option]?
    let reason: String?
    /// How many messages the conversation has that the copy did not when a reply was written.
    let newer: Int?
    /// Other proposals in the same conversation that wait for a yes.
    let alsoWaiting: [String]?
}
