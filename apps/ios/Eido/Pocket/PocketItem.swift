import Foundation

/// One thing in the copy as a list shows it: an email, a day of one conversation, a payment, a
/// document, an event or a to-do. The owner's rules decided on the Mac what of it came along.
struct PocketRow: Identifiable, Equatable, Sendable {
    /// Good while the library that gave it is open.
    struct ID: Hashable, Sendable {
        let part: String
        let row: Int64
    }

    /// How much of it the rules let into the copy.
    enum Shown: String, Sendable {
        case every
        /// Title, who and when.
        case about
        /// Who and when.
        case who
        case count
    }

    let id: ID
    let area: PocketArea
    let source: String
    /// What eido on the Mac calls it: for an email, the hash of its text, as in a proposal about it.
    let ref: String
    /// When it was, or starts. Of an all-day event, the start of that day here.
    let date: Date?
    let ends: Date?
    let title: String?
    let who: String?
    /// How its text begins.
    let opening: String?
    let thread: String?
    let shown: Shown
    /// What else is known, by area. A key the rules hide is not there.
    let facts: JSONValue

    var isAllDay: Bool { facts["allDay"]?.bool ?? false }
    /// Of a to-do. One whose state is hidden or new to this app counts as open, so none goes unseen.
    var isOpen: Bool {
        !["completed", "canceled", "cancelled", "done"].contains(facts["status"]?.string ?? "open")
    }
    /// Of a to-do: when it is due.
    var due: Date? { facts["due"]?.string.flatMap { PocketDate.parse($0, isDay: false) } }
}

/// One thing in full.
struct PocketItem: Identifiable, Equatable, Sendable {
    let row: PocketRow
    /// Nil when the rules left the text on the Mac, or there is none.
    let body: String?

    var id: PocketRow.ID { row.id }
}

/// A thing that a search found.
struct PocketHit: Identifiable, Equatable, Sendable {
    /// A stretch of the text around what was found.
    struct Piece: Equatable, Sendable {
        let text: String
        let isMatch: Bool
    }

    let row: PocketRow
    let excerpt: [Piece]

    var id: PocketRow.ID { row.id }
}

/// Some of the copy's rows, and whether they are all there are.
struct PocketRows: Equatable, Sendable {
    var rows: [PocketRow]
    /// Parts these rows would also come from that are not here yet or can't be opened. The next visit to
    /// the Mac fetches them.
    var missing = 0
}

/// What a search found in one month, newest first. Months come newest first too.
struct PocketFound: Equatable, Sendable {
    let hits: [PocketHit]
    /// How far the search is.
    let searched: Int
    let total: Int
    /// Parts so far that are not here yet or can't be opened. The next visit to the Mac fetches them.
    let missing: Int
    /// There is more than was given: too many matches to list.
    let isCut: Bool
}

/// A change that waited for the owner when the copy was made, as the gate sealed it to this iPhone.
/// Only `PocketWaitingList` makes one, from that text, and `PocketOutbox` signs nothing else.
struct PocketWaiting: Identifiable, Equatable, Sendable {
    let intentId: String
    let kind: String
    /// When it lapses on the Mac. This iPhone only shows it: the Mac decides, by its own clock.
    let lapsesAt: Date?
    /// Checked as every approval is. Nil when it can't be shown in full, and then it can only be turned down.
    let approval: CheckedApproval?
    /// The Mac runs from an older copy of its data, and this may have been done after that was made.
    let mayHaveRun: Bool

    var id: String { intentId }

    fileprivate init(_ prepared: PreparedApproval, lapsesAt: Date?, mayHaveRun: Bool) {
        intentId = prepared.intentId
        kind = prepared.kind
        self.lapsesAt = lapsesAt
        approval = try? CheckedApproval(prepared)
        self.mayHaveRun = mayHaveRun
    }
}

/// Everything that waited (`PocketWaiting` in the schemas).
struct PocketWaitingList: Equatable, Sendable {
    /// When the Mac wrote it down.
    let at: Date
    let items: [PocketWaiting]
    /// How many more waited that are not in the copy, or that this app can't read.
    let leftOut: Int
    /// How many can only be decided on the Mac, since a password or a code is in them.
    let onMac: Int

    init(_ text: Data) throws {
        guard let body = try? JSONDecoder().decode(Body.self, from: text), body.format == PocketFormat.version,
              let at = PocketDate.parse(body.at, isDay: false)
        else { throw PocketError.unreadable }
        self.at = at
        let read = body.items.compactMap { item in
            item.prepared.map {
                PocketWaiting(
                    $0, lapsesAt: item.beside.lapsesAt.flatMap { PocketDate.parse($0, isDay: false) },
                    mayHaveRun: item.beside.mayHaveRun ?? false)
            }
        }
        items = read
        leftOut = (body.leftOut ?? 0) + body.items.count - read.count
        onMac = body.onMac ?? 0
    }

    private struct Body: Decodable {
        let format: Int
        let at: String
        let items: [Item]
        let leftOut: Int?
        let onMac: Int?
    }

    private struct Item: Decodable {
        struct Beside: Decodable {
            var lapsesAt: String?
            var mayHaveRun: Bool?
        }

        let prepared: PreparedApproval?
        let beside: Beside

        init(from decoder: any Decoder) throws {
            prepared = try? PreparedApproval(from: decoder)
            beside = (try? Beside(from: decoder)) ?? Beside()
        }
    }
}

/// Reads the copy's times. They are many, so this is quicker than `ISODate`, which is asked only for
/// a form this does not know.
enum PocketDate {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let whole = Date.ISO8601FormatStyle()

    /// With `isDay` only the day as written counts, whatever its offset says, and it starts at midnight
    /// here. So does a text that is only a day.
    static func parse(_ text: String, isDay: Bool, calendar: Calendar = .current) -> Date? {
        if isDay || text.utf8.count == 10 {
            let parts = text.prefix(10).split(separator: "-").compactMap { Int($0) }
            guard parts.count == 3 else { return nil }
            return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
        }
        return (try? fractional.parse(text)) ?? (try? whole.parse(text)) ?? ISODate.parse(text)
    }
}
