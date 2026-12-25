import Foundation
import Testing

@testable import Eido

/// Text that other people wrote, where the app draws it beside its own words: names, subjects, file names,
/// event titles, chat titles and bills. What a screen would not show is written out in each of them.
struct OthersTextTests {
    /// With a space of no width and a mark that turns the direction of the text after it.
    private static let sent = "Har\u{200B}bor\u{202E} Marina"
    private static let shown = "Har[U+200B]bor[U+202E] Marina"
    private let english = Locale(identifier: "en_US")

    private func decode<Value: Decodable>(_ type: Value.Type, _ json: String) throws -> Value {
        try JSONDecoder().decode(type, from: Data(json.replacingOccurrences(of: "SENT", with: Self.sent).utf8))
    }

    private func dueItem(currency: String = "USD") throws -> DueItem {
        try decode(DueItem.self, #"""
        {"id":1,"action":"SENT","party":"SENT","dueAt":"2027-01-05","entity":{"name":"SENT"},
        "source":{"documentId":"d","title":"SENT"},"amount":{"amountCents":1250,"currency":"\#(currency)"},
        "looksPaid":{"amountCents":1250,"currency":"USD","payee":"SENT","paidOn":"2027-01-04"}}
        """#)
    }

    @Test("a bill: what it asks, who asks it, whose it is, where it is from and who was paid")
    func bills() throws {
        let item = try dueItem()
        #expect(item.what == Self.shown)
        #expect(item.who == Self.shown)
        #expect(item.whose == Self.shown)
        #expect(item.from == Self.shown)
        #expect(ReplyWords.subject(item) == Self.shown)
        let today = try #require(DueDay("2027-01-05"))
        let hint = try #require(item.looksPaid)
        #expect(DayWords.looksPaid(hint, today: today, locale: english) == "Looks paid: $12.50 to \(Self.shown) on Jan 4")
        // A currency that is no code can say anything too.
        let other = try dueItem(currency: "SENT")
        #expect(DayWords.amount(other, locale: english) == "12.50 \(Self.shown)")
    }

    @Test("a reply that is owed: who wrote and about what")
    func replies() throws {
        let reply = try decode(OwedReply.self, #"""
        {"row":{"kind":"mail","documentId":"d","sender":{"name":"SENT","address":"a@example.com"},"subject":"SENT","date":null},
        "obligationId":1,"obligationIds":[1],"deadline":null,"preparation":"ready","drafts":0,"live":null}
        """#)
        #expect(reply.who == Self.shown)
        #expect(reply.about == Self.shown)
    }

    @Test("an event and a line of the morning brief")
    func day() throws {
        let event = DayEvent(id: "e", title: Self.sent, start: Date(), end: Date(), isAllDay: false)
        #expect(event.name == Self.shown)
        let line = try decode(BriefLine.self, #"{"kind":"due","text":"SENT","ledger":{"type":"obligation","id":"1"}}"#)
        let today = try #require(DueDay("2027-01-05"))
        #expect(MorningBrief.text(line, today: today, locale: english) == Self.shown)
    }

    @Test("a document: its name, its kind, its facts, its sender, its files and what goes with it")
    func documents() throws {
        #expect(DocumentText.title(name: Self.sent, source: "gmail") == Self.shown)
        #expect(DocumentText.kind(type: Self.sent, mime: "application/pdf") == Self.shown)
        let extraction = try decode(StoredDocument.Extraction.self, #"""
        {"fields":[{"field":"party","raw":"SENT","value":null,"verified":true},
        {"field":"due_date","raw":"SENT","value":"some day","verified":true}]}
        """#)
        #expect(DocumentText.facts(of: [extraction], locale: english).map(\.value) == [Self.shown, Self.shown])
        #expect(DocumentText.party(.init(name: Self.sent, address: "a@example.com")) == "\(Self.shown), a@example.com")
        #expect(DocumentText.title(of: .init(documentId: nil, name: Self.sent)) == Self.shown)
        let bill = StoredDocument.Linked.Obligation(id: 1, action: "Pay", party: Self.sent, dueAt: nil)
        #expect(DocumentText.detail(of: bill) == Self.shown)
    }

    @Test("money: a transaction, its account and what it paid")
    func money() throws {
        let row = try decode(BankTransaction.self, #"""
        {"id":"t","postedAt":"2026-12-05T00:00:00Z","description":"SENT","amountCents":-100,"currency":"USD",
        "account":{"id":"a","name":"SENT"},"entity":{"id":"e","name":"Sam"},"linkedObligation":{"id":1,"action":"SENT"}}
        """#)
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        #expect(MoneyText.name(row.description) == Self.shown)
        #expect(MoneyText.detail(of: row, namesEntity: false, now: now, locale: english) == "Dec 5, \(Self.shown), \(Self.shown)")
        #expect(LibraryMoney.plain(minor: 100, currency: Self.sent, locale: english) == "1.00 \(Self.shown)")
    }

    @Test("chats: a title, a source and what a search found")
    func chats() throws {
        let chat = PastChat(id: "c", lastActivityAt: "2026-12-05T12:00:00Z", title: Self.sent, archived: false, documentCount: nil)
        #expect(PastChatText.title(chat) == Self.shown)
        let source = try decode(AskAnswer.Citation.self, #"""
        {"tag":"M1","documentId":"d","source":"gmail","sourceRef":"r","title":"SENT","occurredAt":null,"injectionSuspected":false}
        """#)
        #expect(AskPresentation.label(for: source) == Self.shown)
        // A mark that stands on the match's own sign does not keep the match from being found.
        let found = AskPresentation.highlighted(snippet: "one\ntwo \u{202E}\u{E000}\u{301}three\u{E001} four")
        #expect(String(found.characters).unicodeScalars.elementsEqual("one two [U+202E]\u{301}three four".unicodeScalars))
        #expect(found.runs.contains { $0.inlinePresentationIntent == .stronglyEmphasized })
    }

    @Test("what eido did: a change, a to-do and what a run could not undo")
    func activity() throws {
        #expect(ActivityWords.name(Self.sent) == Self.shown)
        #expect(ActivityWords.name("") == nil)
        let entry = ActivityEntry(
            seq: 1, ts: "2026-12-05T12:00:00Z", displayActor: "you", action: "execute", target: "i-1", detailHash: "",
            undo: "none", description: nil, title: Self.sent, thingsTodoId: nil)
        let deed = try #require(ActivityDays.deeds([entry]).first)
        #expect(deed.title(nil) == Self.shown)
        let unnamed = ActivityEntry(
            seq: 1, ts: "2026-12-05T12:00:00Z", displayActor: "you", action: "execute", target: "i-1", detailHash: "",
            undo: "none", description: nil, title: nil, thingsTodoId: "t")
        let todo = ActivityTodo(id: "t", title: Self.sent, status: "open")
        #expect(ActivityDays.deeds([unnamed]).first?.title(todo) == Self.shown)
        for (row, todo) in [(entry, nil), (unnamed, todo)] as [(ActivityEntry, ActivityTodo?)] {
            #expect(ActivityStory(id: "i-1", steps: [], item: nil, entry: row, copy: nil, todo: todo).name == Self.shown)
        }
        let run = try decode(ActivityRun.self, #"""
        {"id":"i-1","party":"claude","from":"","to":"","changes":1,"kinds":[],"undoIds":[],"undone":0,
        "cannotUndo":[{"kind":"things.add_todo","count":1,"titles":["SENT"]}]}
        """#)
        #expect(ActivityRunWords.kept(run) == Self.shown)
    }

    @Test("a cleaned text is named by what is in it")
    func clean() {
        #expect(CleanText.name([Self.sent], count: 1) == Self.shown)
    }

    @Test("one character without an end is cut into pages as any text is, and what can't be seen is left out")
    func pages() {
        let endless = String(repeating: "\u{1100}", count: 50_000)
        let pages = DocumentText.pages([endless], length: 4_000)
        #expect(pages.count == 13)
        #expect(pages.allSatisfy { $0.unicodeScalars.count <= 4_000 })
        #expect(DocumentText.pages(["Hi\u{34F}\u{200C}\u{AD} Kai\u{202E}", "", "Sam"]) == ["Hi Kai\n\nSam"])
    }
}
