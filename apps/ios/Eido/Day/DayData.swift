import Foundation

/// One event of the day: in the calendar, or only proposed.
struct DayEvent: Equatable, Identifiable, Sendable {
    let id: String
    let title: String
    let start: Date
    let end: Date
    let isAllDay: Bool
    /// The proposal a proposed event waits for. Nil for one that is in the calendar.
    var intentId: String?

    var isProposed: Bool { intentId != nil }

    /// What the event is called on screen. Whoever sent the invitation wrote the title.
    var name: String { title.isEmpty ? "Untitled event" : ApprovalText.line(title) }
}

/// The day's Apple Calendar events (`GET /api/core/today/events`), or why they can't be read.
struct DayEvents: Equatable, Sendable {
    let day: DueDay
    /// The zone times are shown in: the owner's, or this iPhone's when eido knows none.
    let zone: TimeZone
    let interval: DateInterval
    /// Nil when Apple Calendar can be read.
    let unavailable: String?
    let events: [DayEvent]

    init(day: DueDay, zone: TimeZone, interval: DateInterval, unavailable: String?, events: [DayEvent]) {
        self.day = day
        self.zone = zone
        self.interval = interval
        self.unavailable = unavailable
        self.events = events
    }

    /// Throws when a field that is needed can't be read, so a day is never shown with a hole in it.
    init(_ body: Body) throws {
        guard let zone = TimeZone(identifier: body.timezone), let day = DueDay(body.date),
              let interval = day.interval(in: zone)
        else { throw APIError.invalidResponse }
        self.day = day
        self.zone = OwnerZone.shown(zone)
        self.interval = interval
        unavailable = body.appleCalendarAvailable ? nil : DayWords.unavailable(body.unavailableCause)
        // Two calendars can hold the same event, under one id.
        var copies: [String: Int] = [:]
        events = try body.events.map { event in
            guard let start = ISODate.parse(event.start), let end = ISODate.parse(event.end) else {
                throw APIError.invalidResponse
            }
            let copy = copies[event.id, default: 0]
            copies[event.id] = copy + 1
            return DayEvent(
                id: copy == 0 ? event.id : "\(event.id) copy \(copy)", title: event.title, start: start,
                end: max(start, end), isAllDay: event.allDay)
        }
    }

    /// The new events among what waits that would fall on this day.
    func proposed(_ items: [WaitingItem]) -> [DayEvent] {
        items.compactMap { item in
            guard let event = item.event, let start = ISODate.parse(event.start), let end = ISODate.parse(event.end),
                  let days = Self.days(event, start: start, end: end, zone: zone), days.contains(day)
            else { return nil }
            return DayEvent(
                id: "proposed \(item.id)", title: item.title ?? ApprovalWords.describe(item.kind), start: start,
                end: max(start, end), isAllDay: event.allDay, intentId: item.id)
        }
    }

    /// The first and the last day of a proposed event. One that lasts all day has its days as they are
    /// written, the last one not included.
    private static func days(
        _ event: WaitingItem.Event, start: Date, end: Date, zone: TimeZone
    ) -> ClosedRange<DueDay>? {
        let first = event.allDay ? DueDay(String(event.start.prefix(10))) : DueDay(start, in: zone)
        let last = event.allDay
            ? DueDay(String(event.end.prefix(10)))?.adding(days: -1)
            : DueDay(max(start, end.addingTimeInterval(-0.001)), in: zone)
        guard let first, let last else { return nil }
        return first...max(first, last)
    }

    struct Body: Decodable {
        struct Event: Decodable {
            let id: String
            let title: String
            let start: String
            let end: String
            let allDay: Bool
        }

        let timezone: String
        let date: String
        let appleCalendarAvailable: Bool
        let unavailableCause: String?
        let events: [Event]
    }
}

enum OwnerZone {
    /// Core answers in UTC when no profile says where the owner lives. This iPhone knows better.
    static func shown(_ zone: TimeZone, device: TimeZone = .current) -> TimeZone {
        ["Etc/UTC", "UTC", "GMT"].contains(zone.identifier) ? device : zone
    }
}

/// A bank payment that seems to have paid an open bill. Only the owner closes the bill.
struct PaidHint: Decodable, Hashable, Sendable {
    let amountCents: Int
    let currency: String
    let payee: String
    let paidOn: String
}

/// Something the owner has to do by a day, as `/obligations` and `/today/due-soon` list it.
struct DueItem: Decodable, Equatable, Identifiable, Sendable {
    struct Entity: Decodable, Equatable, Sendable { let name: String }
    struct Source: Decodable, Equatable, Sendable {
        let documentId: String
        let title: String?
        /// The date of the document, when it says one.
        let occurredAt: String?
    }
    /// What it asks for, in the smallest unit of its currency.
    struct Amount: Decodable, Equatable, Sendable {
        let amountCents: Int
        let currency: String
    }

    let id: Int
    let action: String
    let party: String?
    let dueAt: String?
    /// `open`, `done` or `dismissed`. The day's list leaves it out: all of its rows are open.
    let status: String?
    /// Set only on a reply: `owed` by the owner, or one the owner is `waiting` for.
    let direction: String?
    let entity: Entity
    let source: Source
    /// Absent when its document gives none, or several.
    let amount: Amount?
    let looksPaid: PaidHint?

    var day: DueDay? { dueAt.flatMap { DueDay($0) } }
    var isReply: Bool { direction != nil }
    /// Something to pay, not only a date to keep.
    var isPayment: Bool { amount != nil || looksPaid != nil }

    // MARK: On screen

    /// What is to be done, who asks for it and whose it is, all read from a document someone sent.
    var what: String { ApprovalText.line(action) }
    var who: String? { party.map(ApprovalText.line) }
    var whose: String { ApprovalText.line(entity.name) }
    /// What the document is called. Nil when it has no name.
    var from: String? { source.title.flatMap { $0.isEmpty ? nil : ApprovalText.line($0) } }
}

/// What is due soon, and the day core counts from (`GET /api/core/today/due-soon`).
struct DueSoon: Equatable, Sendable {
    let today: DueDay
    let items: [DueItem]
    /// Core has more than it sent.
    let isCut: Bool

    struct Body: Decodable {
        let timezone: String
        let fromDate: String
        let entries: [DueItem]
        let nextOffset: Int?
    }

    init(_ body: Body, now: Date = Date(), device: TimeZone = .current) throws {
        guard let zone = TimeZone(identifier: body.timezone), let from = DueDay(body.fromDate) else {
            throw APIError.invalidResponse
        }
        // Without a profile core counts in UTC, which can be a day off here.
        let isKnown = OwnerZone.shown(zone, device: device) == zone
        today = isKnown ? from : DueDay(now, in: device) ?? from
        // A reply has a day too, but it is a reply: it is on the list of those.
        items = body.entries.filter { !$0.isReply }
        isCut = body.nextOffset != nil
    }
}

/// Every row of a list, read page by page.
struct DueItems: Equatable, Sendable {
    let items: [DueItem]
    /// There are more than this reads.
    let isCut: Bool
}

/// The local changes core has for a due item. None of them leaves the Mac, and each can be undone.
enum DueChange: String, Sendable {
    case done, resolve, reopen

    /// The status the item is in afterwards.
    var leaves: String { self == .reopen ? "open" : "done" }
}

extension CoreClient {
    static let maxDueItems = 1000

    func dayEvents() async throws -> DayEvents {
        try DayEvents(try await api.get("/api/core/today/events", as: DayEvents.Body.self))
    }

    func dueSoon() async throws -> DueSoon {
        try DueSoon(try await api.get("/api/core/today/due-soon?limit=200", as: DueSoon.Body.self))
    }

    /// The open items, or only the replies of one `direction`.
    func openDueItems(direction: String? = nil) async throws -> DueItems {
        let filter = direction.map { "&direction=\(Self.encode($0))&order=newest" } ?? ""
        var items: [DueItem] = []
        var known: Set<Int> = []
        var next: Int? = 0
        while let offset = next, items.count < Self.maxDueItems {
            let page: DueItemPage = try await api.get("/api/core/obligations?status=open\(filter)&limit=200&offset=\(offset)")
            // A row that moved between two pages would come twice.
            items += page.obligations.filter { known.insert($0.id).inserted }
            next = page.nextOffset
            if let next, next <= offset { throw APIError.invalidResponse }
        }
        return DueItems(items: items, isCut: next != nil)
    }

    /// One item by its id, whatever its status. Nil when there is none.
    func dueItem(_ id: Int) async throws -> DueItem? {
        let page: DueItemPage = try await api.get("/api/core/obligations?id=\(id)")
        return page.obligations.first { $0.id == id }
    }

    func changeDueItem(_ id: Int, _ change: DueChange) async throws {
        struct State: Decodable {
            let id: Int
            let status: String
        }
        let state: State = try await api.post("/api/core/obligations/\(id)/\(change.rawValue)", body: NoFields())
        guard state.id == id, state.status == change.leaves else { throw APIError.invalidResponse }
    }

    private struct DueItemPage: Decodable {
        let obligations: [DueItem]
        let nextOffset: Int?
    }
}

/// Why a local change was not saved, or can't be known to be.
enum DueChangeProblem: Equatable, Sendable {
    /// No usable answer, so the change may have been made.
    case noAnswer
    case changedElsewhere
    case gone
    /// The session ended, or may not do this.
    case turnedAway
    case refused

    init(_ error: any Error) {
        switch error {
        case _ where APIError.isUnclear(error): self = .noAnswer
        case APIError.http(let status, let code):
            switch code {
            case "invalid_transition": self = .changedElsewhere
            case "not_found": self = .gone
            default: self = status == 401 || status == 403 ? .turnedAway : .refused
            }
        default:
            self = .refused
        }
    }

    var message: String {
        switch self {
        case .noAnswer: "No answer came back, so this may or may not be saved."
        case .changedElsewhere: "This was already changed somewhere else."
        case .gone: "This is gone."
        case .turnedAway: "Your Mac turned this down. Nothing changed."
        case .refused: "eido could not save this. Try again."
        }
    }
}

/// One line of the morning brief.
struct BriefLine: Decodable, Equatable, Sendable {
    struct Ledger: Decodable, Equatable, Sendable {
        let type: String
        let id: String?
    }
    struct Source: Decodable, Equatable, Sendable { let documentId: String }

    /// `overdue`, `due`, `changed`, `needs-you`, `deferred` or `more`.
    let kind: String
    let text: String
    let ledger: Ledger
    let source: Source?
    let reply: Bool?
    /// On a `more` line: it closes the list of what can wait.
    let deferred: Bool?
    let looksPaid: PaidHint?
}

/// The latest morning brief (`GET /api/core/brief/latest`).
struct MorningBrief: Decodable, Equatable, Sendable {
    let date: String
    let generatedAt: String
    let lines: [BriefLine]
    let coverageLine: String
}

extension CoreClient {
    /// Nil when there is no brief yet.
    func latestBrief() async throws -> MorningBrief? {
        do {
            return try await api.get("/api/core/brief/latest", as: MorningBrief.self)
        } catch APIError.http(404, _) {
            return nil
        }
    }

    /// Opens the card that confirms a detail read from a document, and returns the proposal that
    /// now waits. Nil when nothing is left to confirm.
    func confirmCard(extraction: Int) async throws -> String? {
        struct Request: Encodable { let extractionId: Int }
        struct Card: Decodable { let intentId: String }
        do {
            let card: Card = try await api.post(
                "/api/core/extractions/confirm-card", body: Request(extractionId: extraction))
            return card.intentId
        } catch APIError.http(404, _) {
            return nil
        }
    }
}

/// A connection as the gate reports it (`GET /api/gate/connector-settings`): only what tells
/// whether it has stopped.
struct DayConnection: Decodable, Equatable, Sendable {
    struct Drift: Decodable, Equatable, Sendable {}

    let name: String
    let enabled: Bool
    let health: String
    let unavailable: String?
    let lastError: String?
    let credentialStored: Bool?
    let drift: Drift?

    var title: String {
        switch name {
        case "gmail": "Gmail"
        case "drive": "Drive"
        case "proton-mail": "Proton Mail"
        case "proton-calendar": "Proton Calendar"
        case "simplefin": "SimpleFIN"
        case "files": "Local folders"
        case "things": "Things"
        case "apple-eventkit": "Apple Calendar and Reminders"
        case "messages": "Messages"
        default: name
        }
    }

    /// Why it does not work, in a few words. Nil while it works or tries again by itself, and when
    /// it was never set up: that is a choice, not a problem.
    var stopped: String? {
        guard credentialStored != false else { return nil }
        if !enabled {
            if drift != nil { return "What it can do changed" }
            return lastError == "auth_failed" ? "Its access was refused" : "It was turned off"
        }
        if unavailable == "session_unavailable" { return "Your Mac is signed out" }
        return health == "open" ? "It is not answering" : nil
    }
}

/// An approved change that did not run, as the gate lists it.
struct DayNotRun: Decodable, Equatable, Sendable {
    let outcome: String
    let code: String?
    let at: String

    /// Still asks for the owner: one whose outcome only they can say, until they say it, and any
    /// other for a week after its last try.
    func needsOwner(at now: Date) -> Bool {
        if outcome == "unknown", code != "changed_during_execution" { return true }
        guard let tried = ISODate.parse(at) else { return true }
        return now.timeIntervalSince(tried) < 7 * 86_400
    }
}

/// When each change that went through happened, newest first.
struct DayDone: Equatable, Sendable {
    let times: [Date]
    /// There were more than this reads.
    let isCut: Bool
}

extension GateClient {
    func dayConnections() async throws -> [DayConnection] {
        struct Body: Decodable { let connectors: [DayConnection] }
        let body: Body = try await api.get("/api/gate/connector-settings")
        return body.connectors
    }

    func dayNotRun() async throws -> [DayNotRun] {
        struct Body: Decodable { let items: [DayNotRun] }
        let body: Body = try await api.get("/api/gate/executions/not-run")
        return body.items
    }

    /// The changes that went through since `start` and were not undone, from the record of what
    /// eido did, a few pages at most.
    func dayDone(since start: Date) async throws -> DayDone {
        struct Page: Decodable {
            struct Entry: Decodable {
                let ts: String
                let action: String
                let undo: String
            }

            let entries: [Entry]
            let nextBefore: Int?
        }
        var times: [Date] = []
        var before: Int?
        for _ in 0..<6 {
            let cursor = before.map { "&before=\($0)" } ?? ""
            let page: Page = try await api.get("/api/gate/audit?view=actions&limit=50\(cursor)")
            for entry in page.entries {
                guard let time = ISODate.parse(entry.ts) else { throw APIError.invalidResponse }
                guard time >= start else { return DayDone(times: times, isCut: false) }
                // `execute` is a change that was made. A refusal or a failure has a longer name.
                if entry.action == "execute", entry.undo != "done" { times.append(time) }
            }
            guard let next = page.nextBefore else { return DayDone(times: times, isCut: false) }
            before = next
        }
        return DayDone(times: times, isCut: true)
    }
}
