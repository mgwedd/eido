import Foundation
import Testing

@testable import Eido

/// What the copy says, and above all what it does not.
@MainActor
struct AwayWordsTests {
    private static let english = Locale(identifier: "en_US")
    private static var honolulu: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Pacific/Honolulu") ?? .gmt
        return calendar
    }
    private static func at(_ text: String) throws -> Date { try #require(ISODate.parse(text)) }

    @Test("how old the copy is, as a person would say it", arguments: [
        ("2026-12-25T19:40:00Z", "As of 9:40 this morning"), ("2026-12-26T00:10:00Z", "As of 2:10 this afternoon"),
        ("2026-12-26T05:05:00Z", "As of 7:05 this evening"), ("2026-12-25T07:40:00Z", "As of yesterday at 9:40 PM"),
        ("2026-12-05T19:40:00Z", "As of Dec 5 at 9:40 AM"), ("2025-12-05T19:40:00Z", "As of Dec 5, 2025 at 9:40 AM"),
    ])
    func age(made: String, expected: String) throws {
        let said = PocketWords.age(
            try Self.at(made), now: try Self.at("2026-12-26T08:00:00Z"), calendar: Self.honolulu, locale: Self.english)
        // The system puts a narrow space before AM and PM.
        #expect(said.replacingOccurrences(of: "\u{202F}", with: " ") == expected)
    }

    private static let yes = PocketEntry.Content.decision(PocketDecision(
        intentId: "i-1", kind: "email.send", title: "Email to ada@example.com",
        signed: PocketDecision.Signed(nonce: "n", credentialId: "c", authenticatorData: "a", clientDataJSON: "d", signature: "s"),
        reason: nil))
    private static let no = PocketEntry.Content.decision(
        PocketDecision(intentId: "i-1", kind: "email.send", title: nil, signed: nil, reason: nil))
    private static let draft = PocketEntry.Content.draft(.todo(PocketDraft.Todo(title: "Buy filters")))

    private func words(_ content: PocketEntry.Content, _ state: PocketEntry.State) -> PocketStateWords {
        PocketStateWords(PocketEntry(id: "e", writtenAt: Date(), content: content, state: state))
    }

    private func said(_ content: PocketEntry.Content, _ state: PocketEntry.State) -> String {
        let words = words(content, state)
        return "\(words.line). \(words.more ?? "")"
    }

    @Test("before the Mac has spoken, nothing is said to have been done, or not")
    func unknown() {
        #expect(said(Self.yes, .kept).contains("nothing has happened yet"))
        for content in [Self.yes, Self.no, Self.draft] {
            for state in [PocketEntry.State.kept, .sending, .mayHaveRun(canAsk: true), .mayHaveRun(canAsk: false)] {
                #expect(words(content, state).state != .done, "\(state)")
            }
        }
        for canAsk in [true, false] {
            let text = said(Self.yes, .mayHaveRun(canAsk: canAsk))
            #expect(text.contains("may have been done"))
            #expect(!text.contains("Not done"))
            #expect(!text.contains("Nothing was"))
        }
    }

    @Test("only the Mac's own answer makes a yes done, by how it ended", arguments: [
        ("executed", FlowState.done, "Sent"), ("failed", .stopped, "It did not go through"),
        ("refused", .stopped, "eido refused it"), ("unknown", .stopped, "Approved, but eido can't tell whether the email was sent"),
        ("something new", .stopped, "Approved, but eido can't tell whether the email was sent"),
    ])
    func done(execution: String, state: FlowState, line: String) {
        let words = words(Self.yes, .done(execution: execution))
        #expect(words.state == state)
        #expect(words.line == line)
    }

    @Test("a yes that did not count says that the proposal still waits, and one that was late says what it met")
    func notRun() {
        for why in [PocketEntry.NotRun.copyOff, .deviceRemoved, .restored] {
            #expect(said(Self.yes, .notRun(why)).hasPrefix("Not done, and it still waits for you"))
        }
        // A no that came after a yes must not read as if nothing had been done.
        #expect(!said(Self.no, .approvedElsewhere).contains("Nothing"))
        #expect(said(Self.yes, .lapsed).contains("Nothing was done"))
        #expect(said(Self.yes, .refused("brand_new_code")).contains("brand new code"))
    }

    @Test("what a draft met is counted, and what needs the owner is told apart from what goes on by itself")
    func proposed() {
        let text = said(Self.draft, .proposed(PocketEntry.Proposed(intentId: "i-9", newer: 2, alsoWaiting: ["i-3"])))
        #expect(text.contains("2 messages came since you wrote it."))
        #expect(text.contains("Another answer there waits too."))
        func needsLook(_ content: PocketEntry.Content, _ state: PocketEntry.State) -> Bool {
            PocketEntry(id: "e", writtenAt: Date(), content: content, state: state).needsLook
        }
        #expect(!needsLook(Self.yes, .kept))
        #expect(!needsLook(Self.yes, .done(execution: "executed")))
        #expect(!needsLook(Self.no, .done(execution: nil)))
        #expect(needsLook(Self.yes, .done(execution: "failed")))
        #expect(needsLook(Self.yes, .notRun(.copyOff)))
        #expect(needsLook(Self.draft, .needsChoice(PocketEntry.Choice(target: "things_list", options: []))))
    }

    @Test("why nothing opened is said, and a copy that only closed is no trouble")
    func trouble() {
        #expect(PocketWords.trouble(PocketError.closed) == nil)
        #expect(PocketWords.trouble(PocketError.keyLost) == PocketWords.lost)
        #expect(PocketWords.trouble(PocketError.tooOld)?.contains("stays closed") == true)
        #expect(PocketWords.notKept(DeviceKeyError.cancelled, isApproval: true) == "Nothing was approved.")
        #expect(PocketWords.notKept(PocketOutbox.Problem.isLost) == PocketWords.lostOutbox)
    }

    // MARK: - Lists and texts

    private func row(
        _ area: PocketArea, title: String? = nil, who: String? = nil, opening: String? = nil, date: String? = nil,
        ends: String? = nil, shown: PocketRow.Shown = .every, facts: JSONValue = [:]
    ) throws -> PocketRow {
        PocketRow(
            id: PocketRow.ID(part: "p", row: 1), area: area, source: "s", ref: "r", date: try date.map(Self.at),
            ends: try ends.map(Self.at), title: title, who: who, opening: opening, thread: nil, shown: shown, facts: facts)
    }

    private func words(_ row: PocketRow) throws -> AwayRowWords {
        AwayRowWords(row, now: try Self.at("2026-12-26T08:00:00Z"), calendar: Self.honolulu, locale: Self.english)
    }

    @Test("a row says what the rules let along, and no more")
    func rows() throws {
        let mail = try words(row(.email, title: "Kitchen tap", who: "Ortiz", date: "2026-12-25T20:00:00Z"))
        #expect(mail.title == "Kitchen tap")
        #expect(mail.detail == "Ortiz \u{00B7} Today")
        #expect(mail.amount == nil)
        #expect(try words(row(.email, who: "Ortiz", shown: .who)).title == "An email")
        #expect(try words(row(.email, title: "Re: Tap", who: "Sam", facts: ["fromMe": true])).detail == "You")
        let paid = try words(row(
            .money, title: "Groceries", who: "Corner Shop", date: "2026-12-05T10:00:00Z",
            facts: ["amountCents": -1250, "currency": "USD"]))
        #expect(paid.title == "Corner Shop")
        #expect(paid.amount == AwayRowWords.Amount(shown: "\u{2212}$12.50", spoken: "$12.50 out"))
        // With the amount hidden there is none, and no zero in its place.
        #expect(try words(row(.money, who: "Corner Shop")).amount == nil)
        #expect(try words(row(.todos, title: "Pack", facts: ["status": "completed", "due": "2026-12-01"])).detail == "Done")
        #expect(try PocketWords.stays(row(.email)) == nil)
        #expect(try PocketWords.stays(row(.email, shown: .about)) == "The text stays on your Mac.")
    }

    @Test("a day of texts is told in this iPhone's time, with the owner's on their side")
    func texts() throws {
        let day = PocketTexts(
            "14:05 Kai Mercer: Can you make it at 7: or later?\n14:06 Me: Yes!\nno sender here", on: try Self.at("2026-12-04T14:06:00Z"))
        #expect(day.lines.map(\.who) == ["Kai Mercer", "Me", ""])
        #expect(day.lines.map(\.isMine) == [false, true, false])
        #expect(day.lines[0].text == "Can you make it at 7: or later?")
        #expect(try day.lines[0].time == Self.at("2026-12-04T14:05:00Z"))
        #expect(day.lines[2].text == "no sender here")
        // With the times hidden the rest still reads.
        let bare = PocketTexts("Kai Mercer: Hello", on: nil)
        #expect(bare.lines.first?.who == "Kai Mercer")
        #expect(bare.lines.first?.time == nil)
        #expect(PocketText.flat("14:05 Kai: One\n14:06 Me: Two", dropsTimes: true) == "Kai: One Me: Two")
    }

    @Test("an excerpt keeps the spaces around what was found, and leaves out what nobody can see")
    func excerpt() {
        let text = PocketText.excerpt([
            PocketHit.Piece(text: "the old\n", isMatch: false), PocketHit.Piece(text: "tap", isMatch: true),
            PocketHit.Piece(text: " \u{200B}drips", isMatch: false),
        ])
        #expect(String(text.characters) == "the old tap drips")
        let bold = text.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }.map { String(text[$0.range].characters) }
        #expect(bold == ["tap"])
        #expect(PocketText.flat(String(repeating: "a", count: 20), most: 10) == String(repeating: "a", count: 10) + "\u{2026}")
    }

    @Test("days hold their events in order, and one that goes on stands on the first day shown")
    func days() throws {
        let from = Self.honolulu.startOfDay(for: try Self.at("2026-12-26T08:00:00Z"))
        let rows = [
            try row(.calendar, title: "Trip", date: "2026-12-20T20:00:00Z", ends: "2026-12-28T20:00:00Z"),
            try row(.calendar, title: "Dentist", date: "2026-12-25T20:00:00Z"),
            try row(.calendar, title: "Dinner", date: "2026-12-27T04:00:00Z"),
        ]
        let days = AwayDay.of(rows, from: from, calendar: Self.honolulu)
        #expect(days.map { $0.rows.map(\.title) } == [["Trip", "Dentist"], ["Dinner"]])
        let now = try Self.at("2026-12-26T08:00:00Z")
        #expect(days.map { $0.title(now: now, calendar: Self.honolulu, locale: Self.english) } == ["Today", "Tomorrow"])
    }

    @Test("the first page leaves out the events that are over")
    func ahead() throws {
        let now = try Self.at("2026-12-26T08:00:00Z")
        let rows = [
            try row(.calendar, title: "Open day", date: "2026-12-26T00:00:00Z", facts: ["allDay": true]),
            try row(.calendar, title: "Swim", date: "2026-12-26T06:00:00Z", ends: "2026-12-26T07:00:00Z"),
            try row(.calendar, title: "Call", date: "2026-12-26T07:30:00Z", ends: "2026-12-26T08:30:00Z"),
            try row(.calendar, title: "Dinner", date: "2026-12-26T10:00:00Z"),
        ]
        #expect(AwayToday.ahead(rows, at: now).map(\.title) == ["Open day", "Call", "Dinner"])
    }

    @Test("a list starts with as many months as fill a screen")
    func months() {
        #expect(AwayMonths.opening([40, 30]) == 1)
        #expect(AwayMonths.opening([3, 4, 9, 50]) == 3)
        #expect(AwayMonths.opening([3, 4]) == 2)
        #expect(AwayMonths.opening([]) == 0)
    }

    @Test("a conversation has each part once, oldest first, however its pieces come")
    func conversation() throws {
        func part(_ ref: String, _ date: String) throws -> PocketItem {
            PocketItem(
                row: PocketRow(
                    id: PocketRow.ID(part: "p", row: 1), area: .email, source: "s", ref: ref, date: try Self.at(date), ends: nil,
                    title: nil, who: nil, opening: nil, thread: "t", shown: .every, facts: [:]),
                body: nil)
        }
        let first = try [part("b", "2026-12-02T10:00:00Z"), part("c", "2026-12-03T10:00:00Z")]
        let merged = AwayTalkOrder.merged(first, with: try [part("c", "2026-12-03T10:00:00Z"), part("a", "2026-11-02T10:00:00Z")])
        #expect(merged.map(\.row.ref) == ["a", "b", "c"])
    }
}
