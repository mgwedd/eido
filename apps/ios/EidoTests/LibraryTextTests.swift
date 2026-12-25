import Foundation
import Testing

@testable import Eido

/// Amounts, dates and names of the money and past chats cards.
@MainActor
struct LibraryTextTests {
    private let english = Locale(identifier: "en_US")

    @Test("amounts are exact, to the cent, at any size", arguments: [
        (-8_412, "USD", "\u{2212}$84.12"), (200_000, "USD", "+$2,000.00"), (0, "USD", "$0.00"),
        (-7, "EUR", "\u{2212}\u{20AC}0.07"), (900_719_925_474_099_3, "USD", "+$90,071,992,547,409.93"),
        (1_250, "https://coins.example", "+12.50 https://coins.example"),
    ])
    func amounts(minor: Int, currency: String, text: String) {
        #expect(LibraryMoney.signed(minor: minor, currency: currency, locale: english) == text)
    }

    @Test("a bank's day is the day it posted, west of Greenwich too, and an old one has its year")
    func posted() throws {
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        #expect(LibraryDate.posted("2026-12-05T00:00:00Z", now: now, locale: english) == "Dec 5")
        #expect(LibraryDate.posted("2025-12-05T00:00:00.000Z", now: now, locale: english) == "Dec 5, 2025")
    }

    @Test("a moment is told in the owner's time zone, a plain date is not moved")
    func days() throws {
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        let honolulu = try #require(TimeZone(identifier: "Pacific/Honolulu"))
        #expect(LibraryDate.day("2026-12-05T03:00:00Z", now: now, locale: english, timeZone: honolulu) == "Dec 4")
        #expect(LibraryDate.day("2026-12-05", now: now, locale: english, timeZone: honolulu) == "Dec 5")
        #expect(LibraryDate.day("soon", now: now, locale: english, timeZone: honolulu) == nil)
    }

    private func money(_ handler: @escaping FakeTransport.Handler) throws -> (MoneyModel, FakeTransport) {
        let transport = FakeTransport(handler)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        return (MoneyModel(core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: { false }), transport)
    }

    private nonisolated static let noTransactions = Data(#"{"transactions":[],"accounts":[],"nextOffset":null}"#.utf8)

    @Test("with no bank connected the empty list says so, and a failed read does not claim it")
    func noBank() async throws {
        let status = Counter()
        let (model, _) = try money { request in
            guard request.url?.path == "/api/core/connectors/simplefin/accounts" else { return (200, Self.noTransactions) }
            return status.value == 0 ? (500, Data()) : (404, Data())
        }
        await model.list.refresh()
        await model.bank.refresh()
        #expect(model.emptyText == "No transactions yet.")
        #expect(!model.needsBank)
        status.increment()
        await model.bank.refresh()
        #expect(model.emptyText == "No bank is connected.")
        #expect(model.needsBank)
    }

    @Test("choosing an account reads only its transactions, and the choice of accounts stays")
    func account() async throws {
        let (model, transport) = try money { _ in
            (200, Data(#"""
            {"transactions":[],"accounts":[{"id":"a&1","name":"Checking"},{"id":"a2","name":"Savings"}],"nextOffset":null}
            """#.utf8))
        }
        await model.list.refresh()
        model.account = "a&1"
        #expect(model.choices.map(\.name) == ["Checking", "Savings"])
        await model.list.refresh()
        #expect(transport.requests.last?.url?.query == "limit=50&offset=0&account=a%261")
        #expect(model.emptyText == "No transactions in this account.")
    }

    @Test("an account nobody chose an owner for says its transactions are not kept")
    func unassigned() throws {
        let account = try JSONDecoder().decode(BankAccount.self, from: Data(#"""
        {"id":"a1","name":"Checking","currency":"USD","balanceCents":-1250,"balanceAt":null,"entityId":null,"backfillPending":false}
        """#.utf8))
        #expect(MoneyText.detail(of: account) == "Choose whose it is. Until then its transactions are not kept.")
        #expect(MoneyText.balance(of: account, locale: english) == "\u{2212}$12.50")
    }

    @Test("chats without a title have a name, and one that was put away is read only")
    func chats() throws {
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        func chat(_ id: String, title: String?, archived: Bool, documents: Int?) -> PastChat {
            PastChat(id: id, lastActivityAt: "2026-12-05T12:00:00Z", title: title, archived: archived, documentCount: documents)
        }
        #expect(PastChatText.title(chat("ask", title: nil, archived: false, documents: nil)) == "Main chat")
        #expect(PastChatText.title(chat("c1", title: nil, archived: false, documents: nil)) == "Untitled chat")
        let lease = chat("c2", title: "Lease", archived: true, documents: 1)
        #expect(PastChatText.detail(lease, now: now, locale: english, timeZone: .gmt) == "Dec 5, 1 document, read only")
    }

    @Test("a past chat shows its last turns and counts the ones before")
    func latestTurns() {
        let turns = (1...5).map { Conversation.Turn(id: "t\($0)", role: .user, text: "\($0)", at: "") }
        let latest = PastChatRead.latest(turns, limit: 2)
        #expect(latest.turns.map(\.id) == ["t4", "t5"])
        #expect(latest.earlier == 3)
    }

    // MARK: The demo's data

    private func demo() -> CoreClient {
        CoreClient(api: APIClient(origin: DemoServer.origin, transport: DemoServer()))
    }

    @Test("every document the demo lists opens, the ones other parts point at too")
    func demoDocuments() async throws {
        let core = demo()
        let listed = try await core.documents(query: "", entity: nil, offset: 0, limit: 50).items.map(\.id)
        let shared = ["demo-mail-workshop", "demo-mail-marina", "demo-doc-room", "demo-doc-insurance", "demo-doc-lease"]
        #expect(Set(shared).isSubset(of: Set(listed)))
        for id in listed { #expect(try await DocumentRead.read(id, core: core) != .gone) }
        #expect(try await core.documents(query: "lease rent", entity: nil, offset: 0, limit: 50).items.map(\.id) == ["demo-doc-lease"])
    }

    @Test("the demo's money has a second page, and its chats open and are found")
    func demoMoneyAndChats() async throws {
        let core = demo()
        let first = try await core.transactions(account: nil, offset: 0, limit: 50).page
        let next = try #require(first.nextOffset)
        let second = try await core.transactions(account: nil, offset: next, limit: 50).page
        #expect(Set(first.items.map(\.id)).isDisjoint(with: Set(second.items.map(\.id))))
        #expect(second.nextOffset == nil)
        let hit = try #require(try await core.search("stern", limit: 20).first)
        #expect(hit.snippet.contains("\u{E000}stern\u{E001}"))
        #expect(try await core.conversation(id: hit.conversationId).turns.count == 2)
    }

    @Test("each source has the one name its connection has on every card", arguments: [
        ("gmail", "message/rfc822", "Gmail"), ("gmail", "application/pdf", "Gmail attachment"),
        ("gmail", "application/x-eido-mail-not-read", "Gmail"), ("proton", "application/pdf", "Proton attachment"),
        ("proton", "message/rfc822", "Proton Mail"), ("drive", "application/pdf", "Google Drive"),
        ("files", "text/plain", "Folders"), ("upload", "text/plain", "Uploads"), ("fax", "text/plain", "fax"),
    ])
    func sources(source: String, mime: String, name: String) {
        #expect(DocumentText.source(source, mime: mime) == name)
    }

    @Test("an email that eido could not read says so")
    func unreadMail() {
        #expect(DocumentText.kind(type: nil, mime: "application/x-eido-mail-not-read") == "Email, not read")
    }
}
