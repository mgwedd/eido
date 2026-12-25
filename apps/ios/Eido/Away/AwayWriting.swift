import Foundation
import Observation

/// Something the owner writes away from the Mac: an answer, an email, a to-do or an event.
@MainActor
@Observable
final class AwayWriting: Identifiable {
    enum Kind: Equatable, Sendable {
        case reply(AwayThing, about: String?)
        case email, todo, event
    }

    let id = UUID()
    let kind: Kind
    /// The one in the outbox that is changed. Nil for a new one.
    let entry: PocketEntry.ID?

    var to = ""
    var cc = ""
    var title = ""
    /// The text of a message, or the notes of anything else.
    var text = ""
    var place = ""
    var isAllDay = false
    var start: Date { didSet { keepLength(from: oldValue) } }
    var end: Date
    /// When Things shows a to-do. Nil: it goes to the inbox.
    var when: PocketDraft.Todo.When?
    var deadline: Date?
    private(set) var isKeeping = false
    private(set) var problem: String?

    init(_ kind: Kind, now: Date = Date(), calendar: Calendar = .current) {
        self.kind = kind
        entry = nil
        // The next full hour, for as long as one.
        let hour = calendar.dateInterval(of: .hour, for: now)?.end ?? now
        start = hour
        end = hour.addingTimeInterval(3600)
    }

    /// A draft in the outbox that has not left, to change it. Nil for an answer to something decided.
    init?(changing entry: PocketEntry, now: Date = Date()) {
        guard case .draft(let draft) = entry.content else { return nil }
        self.entry = entry.id
        start = now
        end = now.addingTimeInterval(3600)
        switch draft {
        case .reply(let reply):
            kind = .reply(AwayThing(reply), about: reply.about)
            text = reply.body
        case .email(let email):
            kind = .email
            to = email.to.joined(separator: ", ")
            cc = email.cc.joined(separator: ", ")
            title = email.subject
            text = email.body
        case .todo(let todo):
            kind = .todo
            title = todo.title
            text = todo.notes ?? ""
            when = todo.when
            deadline = todo.deadline
        case .event(let event):
            kind = .event
            title = event.title
            text = event.notes ?? ""
            place = event.location ?? ""
            isAllDay = event.isAllDay
            start = event.start
            end = event.end
        }
    }

    /// Moving the start moves the end with it.
    private func keepLength(from before: Date) {
        end = start.addingTimeInterval(max(end.timeIntervalSince(before), 0))
    }

    // MARK: - What it comes to

    /// Addresses as they are typed: with commas, semicolons or line breaks between them.
    static func addresses(_ typed: String) -> [String] {
        typed.split { $0 == "," || $0 == ";" || $0.isWhitespace }.map(String.init)
    }

    /// Everything but an answer, which needs the open copy for the newest of its conversation.
    private var draft: PocketDraft? {
        func some(_ text: String) -> String? {
            let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : text
        }
        // The boxes for one line grow, so the return key can put a break in them.
        func line(_ text: String) -> String {
            text.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        }
        let title = line(title)
        switch kind {
        case .reply: return nil
        case .email:
            return .email(PocketDraft.Email(
                to: Self.addresses(to), cc: Self.addresses(cc), subject: title, body: text))
        case .todo:
            return .todo(PocketDraft.Todo(title: title, notes: some(text), when: when, deadline: deadline))
        case .event:
            return .event(PocketDraft.Event(
                title: title, start: start, end: end, isAllDay: isAllDay, location: some(line(place)), notes: some(text)))
        }
    }

    var isComplete: Bool {
        draft?.isComplete ?? !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Nothing would be lost by closing it.
    var isEmpty: Bool { [to, cc, title, text, place].allSatisfy { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }

    /// What is missing, once something is there and it can't be kept yet.
    var missing: String? {
        guard !isEmpty, !isComplete else { return nil }
        switch kind {
        case .email where Self.addresses(to).isEmpty: return "It needs an address."
        case .email where !(Self.addresses(to) + Self.addresses(cc)).allSatisfy({ $0.contains("@") }):
            return "One of the addresses is not whole."
        case .event where !isAllDay && end <= start: return "It ends before it starts."
        case .event where isAllDay && end < start: return "It ends before it starts."
        case .todo, .event where title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty: return "It needs a title."
        case .reply, .email: return text.isEmpty ? "It needs a text." : "It is too long."
        default: return "It is too long."
        }
    }

    /// Seals it into the outbox. True once it is there.
    func keep(in pocket: Pocket) async -> Bool {
        guard isComplete, !isKeeping else { return false }
        isKeeping = true
        problem = nil
        defer { isKeeping = false }
        do {
            if let entry {
                try await change(entry, in: pocket)
            } else if case .reply(let thing, _) = kind {
                // It closed while this was written.
                if pocket.library == nil { try await pocket.open() }
                guard let row = try await pocket.library?.find(thing)?.row else { throw PocketError.closed }
                try await pocket.reply(to: row, text)
            } else if let draft {
                try await pocket.outbox.add(draft)
            }
            return true
        } catch {
            problem = PocketWords.notKept(error)
            return false
        }
    }

    private func change(_ id: PocketEntry.ID, in pocket: Pocket) async throws {
        if !pocket.outbox.isOpen { try await pocket.outbox.open() }
        guard let entry = pocket.outbox.entries.first(where: { $0.id == id }) else { throw PocketOutbox.Problem.notFound }
        if case .draft(.reply(var reply)) = entry.content {
            reply.body = text
            try pocket.outbox.change(id, to: .reply(reply))
        } else if let draft {
            try pocket.outbox.change(id, to: draft)
        }
    }
}

extension AwayThing {
    /// What an answer in the outbox is about.
    init(_ reply: PocketDraft.Reply) {
        self.init(id: PocketRow.ID(part: "", row: 0), area: reply.area, source: reply.source, ref: reply.ref)
    }

    init(id: PocketRow.ID, area: PocketArea, source: String, ref: String) {
        self.id = id
        self.area = area
        self.source = source
        self.ref = ref
    }
}

extension PocketLibrary {
    /// The thing itself. A newer copy can have it in another place, so what lies where it was is only
    /// taken when it is still the same.
    func find(_ thing: AwayThing) async throws -> PocketItem? {
        if let item = try? await item(thing.id), item.row.ref == thing.ref, item.row.area == thing.area { return item }
        return try await item(thing.area, source: thing.source, ref: thing.ref)
    }
}
