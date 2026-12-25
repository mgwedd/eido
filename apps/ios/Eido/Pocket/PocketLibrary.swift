import CryptoKit
import Foundation

/// The copy while it is open: what Face ID opened, held in memory and nowhere else. A few parts are
/// open at a time, and the ones used longest ago close first. `close` drops all of it.
actor PocketLibrary {
    /// How old the copy is and what it holds, for the line that always says so.
    struct Contents: Equatable, Sendable {
        /// When the Mac made it.
        let builtAt: Date?
        /// When the Mac was last reached.
        let lastContact: Date
        let areas: [PocketManifest.Area]
    }

    struct Month: Identifiable, Equatable, Sendable {
        /// `2026-12`, or `undated`.
        let month: String
        let items: Int
        var id: String { month }
    }

    /// How many hits a search gives before it says that there are more.
    static let mostHits = 300
    static let openingLetters = 240

    nonisolated let contents: Contents

    private struct Open {
        let database: PocketDatabase
        var used: Int
    }

    private let store: PocketStore
    private let offer: PocketOffer
    private let index: PocketIndex
    private let opener: any PocketOpener
    private let parts: [PocketManifest.Part]
    private let calendar: Calendar
    private let limit: Int
    /// Nil once closed.
    private var key: SymmetricKey?
    private var opened: [String: Open] = [:]
    private var uses = 0

    /// Opens the copy with a key that Face ID just unlocked. `limit` is how many bytes of opened parts
    /// stay in memory.
    static func open(
        from store: PocketStore, with opener: any PocketOpener, at now: Date = Date(),
        calendar: Calendar = .current, limit: Int = 64 << 20
    ) async throws -> PocketLibrary {
        let (copy, index) = try await store.door(at: now)
        let offer = copy.offer
        let grant: PocketGrant
        do {
            grant = try PocketGrant.open(
                offer.sealed, credentialId: offer.credentialId, generation: offer.generation, with: opener)
        } catch PocketError.notOurs {
            // It was sealed to the key before this one.
            throw PocketError.keyLost
        }
        let key = SymmetricKey(data: grant.key)
        let text = try PocketFormat.open(
            try await store.read(index.manifest.sha256), key: key,
            aad: PocketFormat.aad(
                .manifest, credentialId: offer.credentialId, generation: offer.generation,
                name: PocketFormat.manifestName),
            limit: PocketFormat.mostOpenManifestBytes)
        guard let manifest = try? JSONDecoder().decode(PocketManifest.self, from: text), manifest.isSound(for: index)
        else { throw PocketError.unreadable }
        try await store.admit(seq: manifest.seq, generation: offer.generation)
        return PocketLibrary(
            store: store, copy: copy, index: index, opener: opener, key: key, manifest: manifest,
            calendar: calendar, limit: limit)
    }

    private init(
        store: PocketStore, copy: PocketRecord.Copy, index: PocketIndex, opener: any PocketOpener,
        key: SymmetricKey, manifest: PocketManifest, calendar: Calendar, limit: Int
    ) {
        self.store = store
        offer = copy.offer
        self.index = index
        self.opener = opener
        self.key = key
        self.calendar = calendar
        self.limit = limit
        // "undated" sorts before every month here, so it comes last.
        let order = { (part: PocketManifest.Part) in part.month == "undated" ? "" : part.month }
        parts = manifest.parts.sorted { first, second in
            (order(second), first.name.count, first.name) < (order(first), second.name.count, second.name)
        }
        contents = Contents(
            builtAt: PocketDate.parse(manifest.builtAt, isDay: false), lastContact: copy.lastContact,
            areas: manifest.areas)
    }

    /// Drops everything that was opened. Whatever still reads gets `PocketError.closed`.
    func close() {
        key = nil
        opened = [:]
    }

    /// Lets go of the opened parts, when iOS asks for memory. They open again as they are needed.
    func trim() { opened = [:] }

    // MARK: - Lists

    /// The months of one area that hold something, newest first.
    nonisolated func months(of area: PocketArea) -> [Month] {
        var months: [Month] = []
        for part in parts where part.area == area {
            if let last = months.last, last.month == part.month {
                months[months.count - 1] = Month(month: last.month, items: last.items + part.items)
            } else {
                months.append(Month(month: part.month, items: part.items))
            }
        }
        return months
    }

    /// Everything of one area and month, newest first.
    func rows(of area: PocketArea, in month: String) async throws -> PocketRows {
        var found = try await rows { $0.area == area && $0.month == month }
        found.rows.sort(by: Self.isNewer)
        return found
    }

    private func rows(where isWanted: (PocketManifest.Part) -> Bool) async throws -> PocketRows {
        var found = PocketRows(rows: [])
        for part in parts.filter(isWanted) {
            try Task.checkCancellation()
            if let rows = try await reading({ try await self.rows(in: part) }) {
                found.rows += rows
            } else {
                found.missing += 1
            }
        }
        return found
    }

    func item(_ id: PocketRow.ID) async throws -> PocketItem {
        guard let part = parts.first(where: { $0.name == id.part }) else { throw PocketError.damaged }
        guard let item = try await items(in: part, where: "id = ?1", [.integer(id.row)]).first
        else { throw PocketError.damaged }
        return item
    }

    /// The one that eido calls `ref`, such as the email that a proposal answers or passes on. Nil when the
    /// copy does not hold it.
    func item(_ area: PocketArea, source: String?, ref: String) async throws -> PocketItem? {
        for part in parts where part.area == area {
            try Task.checkCancellation()
            guard let found = try await reading({
                try await self.items(in: part, where: "ref = ?1", [.text(ref)])
                    .first { source == nil || $0.row.source == source }
            }) else { continue }
            if let found { return found }
        }
        return nil
    }

    /// The rest of a conversation as it is found, oldest first within each piece. It starts in the month
    /// of `row` and works outwards, since the rest is mostly near.
    nonisolated func thread(of row: PocketRow) -> AsyncThrowingStream<[PocketItem], any Error> {
        Self.stream { give in try await self.findThread(of: row, give) }
    }

    private func findThread(of row: PocketRow, _ give: @Sendable ([PocketItem]) -> Void) async throws {
        guard let thread = row.thread else {
            give([try await item(row.id)])
            return
        }
        let area = parts.filter { $0.area == row.area }
        let home = area.firstIndex { $0.name == row.id.part } ?? 0
        let outwards = area.indices.sorted { (abs($0 - home), $0) < (abs($1 - home), $1) }
        for part in outwards {
            try Task.checkCancellation()
            let found = try await reading {
                try await self.items(
                    in: area[part], where: "thread = ?1 AND source = ?2", [.text(thread), .text(row.source)])
            }
            if let found, !found.isEmpty { give(found.sorted { Self.isNewer($1.row, $0.row) }) }
        }
    }

    /// The newest thing of the same conversation in the copy, for core to tell what came after it. Nil when
    /// it stands alone. Parts that are not here can hide a newer one, and core compares with its own.
    func newest(inThreadOf row: PocketRow) async throws -> PocketRow? {
        guard let thread = row.thread else { return nil }
        var newest: (row: PocketRow, month: String)?
        for part in parts where part.area == row.area {
            // Only together are the parts of one month complete, and the months before it hold older things.
            if let newest, newest.month != part.month { break }
            try Task.checkCancellation()
            let found = try await reading {
                try await self.items(in: part, where: "thread = ?1 AND source = ?2", [.text(thread), .text(row.source)])
            }
            for item in found ?? [] where newest.map({ Self.isNewer(item.row, $0.row) }) ?? true {
                newest = (item.row, part.month)
            }
        }
        return newest?.row
    }

    /// The events of a stretch of time in the order they come, all-day ones first in each day. One that
    /// began before it and still goes on counts, up to three months back.
    func events(from start: Date, to end: Date) async throws -> PocketRows {
        guard start < end else { return PocketRows(rows: []) }
        let back = calendar.date(byAdding: .month, value: -3, to: start) ?? start
        // A day here can lie in the next month of the copy, whose months are those of UTC.
        let months = Self.month(of: back)...Self.month(of: end.addingTimeInterval(86_400))
        var found = try await rows { $0.area == .calendar && months.contains($0.month) }
        found.rows = found.rows.filter { row in
            guard let date = row.date, date < end else { return false }
            return date >= start || (row.ends ?? date) > start
        }.sorted { first, second in
            let days = [first, second].map { calendar.startOfDay(for: $0.date ?? .distantFuture) }
            if days[0] != days[1] { return days[0] < days[1] }
            if first.isAllDay != second.isAllDay { return first.isAllDay }
            return Self.isNewer(second, first)
        }
        return found
    }

    /// The month a part of that time is named after.
    private static func month(of date: Date) -> String {
        String(date.formatted(.iso8601).prefix(7))
    }

    /// The to-dos that are not done: the ones due first, then the others by when they were made, newest first.
    func openTodos() async throws -> PocketRows {
        var found = try await rows { $0.area == .todos }
        found.rows = found.rows.filter(\.isOpen).sorted { first, second in
            switch (first.due, second.due) {
            case let (one?, other?) where one != other: one < other
            case (.some, nil): true
            case (nil, .some): false
            default: Self.isNewer(first, second)
            }
        }
        return found
    }

    /// What waited for a yes when the copy was made. Nil when the Mac could not add it.
    func waiting() async throws -> PocketWaitingList? {
        guard key != nil else { throw PocketError.closed }
        guard let file = index.waiting else { return nil }
        let sealed = try await store.read(file.sha256)
        let text = try opener.open(
            sealed, info: PocketFormat.waitingInfo(credentialId: offer.credentialId, generation: offer.generation))
        return try PocketWaitingList(text)
    }

    // MARK: - Search

    /// Looks through titles, people and texts, month by month from the newest, and gives what each month
    /// holds as soon as it is known. Stop listening to stop it.
    nonisolated func search(
        _ typed: String, in areas: Set<PocketArea>? = nil
    ) -> AsyncThrowingStream<PocketFound, any Error> {
        Self.stream { give in
            guard let query = PocketQuery.match(typed) else { return }
            try await self.find(query, in: areas, give)
        }
    }

    private func find(
        _ query: String, in areas: Set<PocketArea>?, _ give: @Sendable (PocketFound) -> Void
    ) async throws {
        let wanted = parts.filter { areas?.contains($0.area) ?? true }
        var searched = 0
        var given = 0
        var missing = 0
        while searched < wanted.count {
            // One month is several parts, and only together are they newest first.
            let month = wanted[searched...].prefix { $0.month == wanted[searched].month }
            var hits: [PocketHit] = []
            for part in month {
                try Task.checkCancellation()
                let found = try await reading { try await self.hits(for: query, in: part) }
                if let found { hits += found } else { missing += 1 }
            }
            searched += month.count
            hits.sort { Self.isNewer($0.row, $1.row) }
            let isCut = given + hits.count > Self.mostHits
            hits = Array(hits.prefix(Self.mostHits - given))
            given += hits.count
            give(PocketFound(
                hits: hits, searched: searched, total: wanted.count, missing: missing, isCut: isCut))
            if isCut { return }
        }
    }

    /// Runs `work` into a stream that ends with it. Whoever stops listening stops the work.
    private static func stream<Element: Sendable>(
        _ work: @escaping @Sendable (@escaping @Sendable (Element) -> Void) async throws -> Void
    ) -> AsyncThrowingStream<Element, any Error> {
        AsyncThrowingStream { continuation in
            let running = Task {
                do {
                    try await work { _ = continuation.yield($0) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in running.cancel() }
        }
    }

    /// Nil when a part can't be opened: the others still can.
    private func reading<Value>(_ read: () async throws -> Value) async throws -> Value? {
        do {
            return try await read()
        } catch let error as PocketError where error != .closed {
            return nil
        }
    }

    // MARK: - Reading a part

    private static let columns = """
        i.id, i.area, i.source, i.ref, i.at, i.ends, i.title, i.who, substr(i.body, 1, \(openingLetters)), i.thread, \
        i.shown, i.facts
        """

    /// Marks no text holds: the control characters for the start and the end of a text.
    private static let markStart: Character = "\u{02}"
    private static let markEnd: Character = "\u{03}"

    private func rows(in part: PocketManifest.Part) async throws -> [PocketRow] {
        let database = try await open(part)
        var rows: [PocketRow] = []
        try database.rows("SELECT \(Self.columns) FROM items i") { rows.append(row($0, in: part)) }
        return rows
    }

    /// `condition` is one of this file's own. What it compares with is bound.
    private func items(
        in part: PocketManifest.Part, where condition: String, _ values: [PocketDatabase.Value]
    ) async throws -> [PocketItem] {
        let database = try await open(part)
        var items: [PocketItem] = []
        try database.rows("SELECT \(Self.columns), i.body FROM items i WHERE \(condition)", values) {
            items.append(PocketItem(row: row($0, in: part), body: $0.text(12)))
        }
        return items
    }

    private func hits(for query: String, in part: PocketManifest.Part) async throws -> [PocketHit] {
        let database = try await open(part)
        var hits: [PocketHit] = []
        try database.rows(
            """
            SELECT \(Self.columns), snippet(items_fts, -1, ?2, ?3, '…', 16) FROM items_fts
            JOIN items i ON i.id = items_fts.rowid WHERE items_fts MATCH ?1 ORDER BY i.at DESC LIMIT ?4
            """,
            [.text(query), .text(String(Self.markStart)), .text(String(Self.markEnd)), .integer(Int64(Self.mostHits + 1))]
        ) { hits.append(PocketHit(row: row($0, in: part), excerpt: Self.pieces($0.text(12) ?? ""))) }
        return hits
    }

    /// An excerpt taken apart at its marks.
    static func pieces(_ marked: String) -> [PocketHit.Piece] {
        var pieces: [PocketHit.Piece] = []
        var text = ""
        var isMatch = false
        func end() {
            if !text.isEmpty { pieces.append(PocketHit.Piece(text: text, isMatch: isMatch)) }
            text = ""
        }
        for letter in marked {
            switch letter {
            case markStart: end(); isMatch = true
            case markEnd: end(); isMatch = false
            default: text.append(letter)
            }
        }
        end()
        return pieces
    }

    private func row(_ row: PocketDatabase.Row, in part: PocketManifest.Part) -> PocketRow {
        let facts = row.text(11).flatMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0.utf8)) }
        let isDay = facts?["allDay"]?.bool ?? false
        return PocketRow(
            id: PocketRow.ID(part: part.name, row: row.integer(0)),
            area: PocketArea(rawValue: row.text(1) ?? part.area.rawValue), source: row.text(2) ?? "",
            ref: row.text(3) ?? "",
            date: row.text(4).flatMap { PocketDate.parse($0, isDay: isDay, calendar: calendar) },
            ends: row.text(5).flatMap { PocketDate.parse($0, isDay: isDay, calendar: calendar) },
            title: row.text(6), who: row.text(7), opening: row.text(8), thread: row.text(9),
            // One this app does not know is shown as the least that is ever shown.
            shown: row.text(10).flatMap(PocketRow.Shown.init(rawValue:)) ?? .who, facts: facts ?? .object([:]))
    }

    private static func isNewer(_ first: PocketRow, _ second: PocketRow) -> Bool {
        let dates = (first.date ?? .distantPast, second.date ?? .distantPast)
        if dates.0 != dates.1 { return dates.0 > dates.1 }
        return (first.id.part, first.id.row) > (second.id.part, second.id.row)
    }

    /// The part, opened now or still open from before.
    private func open(_ part: PocketManifest.Part) async throws -> PocketDatabase {
        if let database = use(part.name) { return database }
        guard key != nil else { throw PocketError.closed }
        let sealed = try await store.read(part.sha256)
        // The library may have been closed, or the part opened, while the file was read.
        guard let key else { throw PocketError.closed }
        if let database = use(part.name) { return database }
        var file = try PocketFormat.open(
            sealed, key: key,
            aad: PocketFormat.aad(
                .part, credentialId: offer.credentialId, generation: offer.generation, name: part.name),
            limit: PocketFormat.mostOpenPartBytes)
        defer { file.resetBytes(in: file.startIndex..<file.endIndex) }
        let database = try PocketDatabase(file, name: part.name)
        makeRoom(for: database.bytes)
        uses += 1
        opened[part.name] = Open(database: database, used: uses)
        return database
    }

    private func use(_ name: String) -> PocketDatabase? {
        guard key != nil, let open = opened[name] else { return nil }
        uses += 1
        opened[name]?.used = uses
        return open.database
    }

    private func makeRoom(for bytes: Int) {
        while !opened.isEmpty, openedBytes + bytes > limit {
            guard let oldest = opened.min(by: { $0.value.used < $1.value.used })?.key else { return }
            opened[oldest] = nil
        }
    }

    /// How many bytes of opened parts are in memory.
    var openedBytes: Int { opened.values.reduce(0) { $0 + $1.database.bytes } }
    var openedParts: Set<String> { Set(opened.keys) }
}
