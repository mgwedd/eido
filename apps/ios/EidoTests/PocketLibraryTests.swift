import Foundation
import Testing

@testable import Eido

/// Reading and searching an open copy.
@MainActor
struct PocketLibraryTests {
    private func opened(_ parts: [PocketMac.Part], waiting: [PocketMac.Proposal] = []) async throws -> (PocketPhone, PocketLibrary) {
        let phone = try PocketPhone()
        try await phone.turnOn(parts, waiting: waiting)
        try await phone.pocket.open()
        return (phone, try #require(phone.pocket.library))
    }

    private func found(_ typed: String, in library: PocketLibrary) async throws -> [String] {
        var refs: [String] = []
        for try await found in library.search(typed) { refs += found.hits.map(\.row.ref) }
        return refs
    }

    /// Expected from SQLite's own unicode61 with remove_diacritics 2, asked outside the app.
    @Test("search folds as the index does, and finds either spelling of ß")
    func folding() async throws {
        let texts = [
            "Crème brûlée at Zoë's", "Tiếng Việt", "Smørrebrød", "İstanbul trip", "ΑΘΗΝΑ is Athens", "straße 12",
            "e-mail me", "naïve café", "東京 タワー", "No. 5 / 2026",
        ]
        let items = texts.enumerated().map { PocketTestItem(ref: "\($0.offset + 1)", title: $0.element) }
        let (phone, library) = try await opened([("docs/undated", items)])
        let cases: [(String, [String])] = [
            ("creme", ["1"]), ("BRÛLÉE", ["1"]), ("zoe's", ["1"]), ("tieng viet", ["2"]), ("việt", ["2"]),
            ("smorrebrod", []), ("smørre", ["3"]), ("istanbul", ["4"]), ("İstanbul", ["4"]), ("αθηνα", ["5"]),
            ("strasse", ["6"]), ("STRASSE 12", ["6"]), ("Straße", ["6"]), ("e-mail", ["7"]), ("email", []),
            ("cafe naive", ["8"]), ("cafe tieng", []), ("東京", ["9"]), ("京", []), ("5 2026", ["10"]), ("№ — 5", ["10"]),
        ]
        for (typed, expected) in cases {
            #expect(try await found(typed, in: library) == expected, "\(typed)")
        }
        phone.pocket.close()
    }

    @Test("hits come month by month from the newest, with the undated last, and only from the areas asked for")
    func order() async throws {
        let (_, library) = try await opened([
            ("docs/undated", [PocketTestItem(ref: "d-0", title: "tap")]),
            ("email/2025-12", [PocketTestItem(ref: "e-1", at: "2025-12-01T10:00:00.000Z", title: "tap")]),
            ("email/2026-12", [
                PocketTestItem(ref: "e-2", at: "2026-12-01T10:00:00.000Z", title: "tap"),
                PocketTestItem(ref: "e-3", at: "2026-12-05T10:00:00.000Z", title: "other", body: "the old tap drips"),
            ]),
            ("texts/2026-12", [PocketTestItem(ref: "t-1", at: "2026-12-03T10:00:00.000Z", who: "Tap Ortiz", source: "messages")]),
        ])
        var months: [[String]] = []
        var last: PocketFound?
        for try await found in library.search("tap") {
            months.append(found.hits.map(\.row.ref))
            last = found
        }
        #expect(months == [["e-3", "t-1", "e-2"], ["e-1"], ["d-0"]])
        #expect(last?.searched == 4)
        #expect(last?.total == 4)
        var texts: [String] = []
        for try await found in library.search("tap", in: [.texts]) { texts += found.hits.map(\.row.ref) }
        #expect(texts == ["t-1"])
    }

    @Test("a conversation comes from the month asked about outwards, and its newest thing is known")
    func thread() async throws {
        func mail(_ ref: String, _ at: String, _ thread: String?) -> PocketTestItem {
            PocketTestItem(ref: ref, at: at, title: ref, body: "text of \(ref)", thread: thread)
        }
        let (_, library) = try await opened([
            ("email/2026-10", [mail("a", "2026-10-02T10:00:00.000Z", "t")]),
            ("email/2026-11", [mail("c", "2026-11-09T10:00:00.000Z", "t"), mail("b", "2026-11-02T10:00:00.000Z", "t")]),
            ("email/2026-12", [mail("d", "2026-12-02T10:00:00.000Z", "t"), mail("x", "2026-12-20T10:00:00.000Z", nil)]),
        ])
        let row = try #require(try await library.item(.email, source: "gmail", ref: "b")).row
        var pieces: [[String]] = []
        for try await piece in library.thread(of: row) { pieces.append(piece.map(\.row.ref)) }
        #expect(pieces == [["b", "c"], ["d"], ["a"]])
        #expect(try await library.newest(inThreadOf: row)?.ref == "d")
        let alone = try #require(try await library.item(.email, source: nil, ref: "x")).row
        #expect(try await library.newest(inThreadOf: alone) == nil)
        #expect(try await library.item(.email, source: "proton-mail", ref: "b") == nil)
    }

    @Test("events of a stretch of time, all-day ones first, with one that began before and goes on")
    func events() async throws {
        func event(_ ref: String, _ at: String, _ ends: String, allDay: Bool = false) -> PocketTestItem {
            PocketTestItem(ref: ref, at: at, ends: ends, title: ref, source: "calendar", facts: #"{"allDay":\#(allDay)}"#)
        }
        let (_, library) = try await opened([
            ("calendar/2026-11", [event("trip", "2026-11-28T10:00:00.000Z", "2026-12-09T10:00:00.000Z")]),
            ("calendar/2026-12", [
                event("late", "2026-12-08T20:00:00.000Z", "2026-12-08T21:00:00.000Z"),
                event("day", "2026-12-08T00:00:00.000Z", "2026-12-09T00:00:00.000Z", allDay: true),
                event("before", "2026-12-06T10:00:00.000Z", "2026-12-06T11:00:00.000Z"),
                event("after", "2026-12-12T10:00:00.000Z", "2026-12-12T11:00:00.000Z"),
            ]),
        ])
        let calendar = Calendar.current
        let start = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 8)))
        let end = try #require(calendar.date(byAdding: .day, value: 2, to: start))
        #expect(try await library.events(from: start, to: end).rows.map(\.ref) == ["trip", "day", "late"])
    }

    @Test("open to-dos come by when they are due, and one whose state is hidden still shows")
    func todos() async throws {
        func todo(_ ref: String, _ facts: String) -> PocketTestItem {
            PocketTestItem(ref: ref, at: "2026-12-01T10:00:00.000Z", title: ref, source: "things", facts: facts)
        }
        let (_, library) = try await opened([
            ("todos/2026-12", [
                todo("later", #"{"status":"open","due":"2026-12-30"}"#), todo("hidden", "{}"),
                todo("done", #"{"status":"completed","due":"2026-12-01"}"#),
                todo("soon", #"{"status":"open","due":"2026-12-26"}"#),
            ]),
        ])
        #expect(try await library.openTodos().rows.map(\.ref) == ["soon", "later", "hidden"])
    }

    @Test("only so much stays open in memory, and everything still reads")
    func memory() async throws {
        let vectors = try PocketVectors.load()
        let store = try await vectors.store(at: PocketPhone.start)
        let library = try await PocketLibrary.open(
            from: store, with: vectors.key().unlock(reason: ""), at: PocketPhone.start, limit: 1)
        #expect(try await library.rows(of: .email, in: "2026-12").rows.count == 3)
        #expect(await library.openedParts == ["email/2026-12"])
        await library.trim()
        #expect(await library.openedBytes == 0)
        #expect(try await library.rows(of: .email, in: "2026-12").rows.count == 3)

        let (_, many) = try await opened([PocketSyncTests.december, PocketSyncTests.november])
        _ = try await many.rows(of: .email, in: "2026-12")
        _ = try await many.rows(of: .email, in: "2026-11")
        #expect(await many.openedParts.count == 2)
    }

    @Test("what waits is read as every approval is, with what was left out and what may have been done before")
    func waiting() async throws {
        let forged = PocketMac.Proposal(id: "i-2", payload: "not json", mayHaveRun: true)
        let (_, library) = try await opened(
            [PocketSyncTests.december], waiting: [PocketMac.Proposal(id: "i-1"), forged])
        let list = try #require(try await library.waiting())
        #expect(list.items.map(\.intentId) == ["i-1", "i-2"])
        #expect(list.items[0].approval?.args["subject"]?.string == "Tap")
        #expect(list.items.map(\.mayHaveRun) == [false, true])
        // It can't be shown, so there is nothing to approve.
        #expect(list.items[1].approval == nil)
        #expect(list.leftOut == 2)
        #expect(list.onMac == 1)
    }
}
