import Foundation
import Testing

@testable import Eido

@MainActor
struct ChatModelTests {
    private let transport = FakeTransport { request in
        request.url?.path == "/api/core/ask" ? (200, Data(FakeServer.answeredBody.utf8)) : (404, Data())
    }
    private let ask: AskModel
    private let chat: ChatModel

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        ask = AskModel(core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: { false })
        chat = ChatModel(ask: ask)
    }

    private func order() -> [String] {
        chat.items.map { item in
            switch item.content {
            case .entry(let entry): entry.question
            case .card(let card): card.ref.kind.rawValue + (card.isFolded ? " folded" : "")
            }
        }
    }

    @Test("a phrase that names a thing opens its card and asks the model nothing", arguments: [
        ("What's waiting?", ThingKind.waiting), ("what\u{2019}s waiting", .waiting), ("  MY  day ", .day),
        ("What eido did", .done), ("connections", .connections), ("Show my bills, please", .bills),
        ("who needs a reply?", .replies), ("What have you done, eido?", .done), ("Is everything working?", .health),
    ])
    func phrases(typed: String, kind: ThingKind) throws {
        let t = try Self()
        t.ask.draft = typed
        t.chat.send()
        #expect(t.order() == [kind.rawValue])
        #expect(t.ask.draft.isEmpty)
        #expect(t.transport.requests.isEmpty)
    }

    @Test("the owner is done typing once the words went, and not while they still wait in the box")
    func doneTyping() async throws {
        let t = try Self()
        t.ask.draft = String(repeating: "a", count: AskModel.maxQuestionLength + 1)
        #expect(!t.chat.sendTyped())
        t.ask.draft = "my day"
        #expect(t.chat.sendTyped())
        t.ask.draft = "When is the workshop?"
        #expect(t.chat.sendTyped())
        #expect(await waitUntil { !t.ask.isPending })
    }

    @Test("words that only contain a thing's name are a question")
    func question() async throws {
        let t = try Self()
        t.ask.draft = "What's waiting for Ada at the workshop?"
        t.chat.send()
        #expect(await waitUntil { !t.ask.isPending })
        #expect(t.order() == ["What's waiting for Ada at the workshop?"])
        #expect(t.transport.requests.count == 1)
    }

    @Test("cards and questions stay in the order they came")
    func order() async throws {
        let t = try Self()
        t.chat.open(ThingRef(.day))
        t.ask.draft = "first"
        t.chat.send()
        #expect(await waitUntil { !t.ask.isPending })
        t.chat.open(ThingRef(.bills))
        t.ask.draft = "second"
        t.chat.send()
        #expect(await waitUntil { !t.ask.isPending })
        #expect(t.order() == ["day", "first", "bills", "second"])
    }

    @Test("opening the same card again folds the earlier one, and another card stays")
    func folds() throws {
        let t = try Self()
        t.chat.open(ThingRef(.day))
        t.chat.open(ThingRef(.waiting, ["intent": "a"]))
        t.chat.open(ThingRef(.waiting, ["intent": "b"]))
        t.chat.open(ThingRef(.day))
        #expect(t.order() == ["day folded", "waiting", "waiting", "day"])
    }

    @Test("a card opened after a question that a past chat took the place of stays in the chat")
    func replaced() throws {
        let t = try Self()
        t.ask.draft = "never mind"
        t.chat.send()
        t.chat.open(ThingRef(.bills))
        t.ask.cancel()
        #expect(t.order() == ["never mind", "bills"])
        #expect(t.ask.resume(Conversation(id: "c-1", conversationId: "c-1", turns: [])))
        #expect(t.order() == ["bills"])
    }

    @Test("opening a card in the chat closes what lay over it")
    func closesOverlays() throws {
        let t = try Self()
        t.chat.isEverythingShown = true
        t.chat.show(ThingRef(.done))
        #expect(!t.chat.isEverythingShown)
        t.chat.open(ThingRef(.day))
        #expect(t.chat.full == nil)
    }

    @Test("no phrase opens two things")
    func phrasesAreUnique() {
        let phrases = Thing.all.flatMap(\.phrases)
        #expect(Dictionary(grouping: phrases, by: { $0 }).filter { $0.value.count > 1 }.isEmpty)
        for thing in Thing.all {
            for phrase in thing.phrases + [thing.title] { #expect(Thing.matching(phrase)?.kind == thing.kind) }
        }
    }

    @Test("what the owner calls theirs opens the card", arguments: [
        ("My queue", ThingKind.waiting), ("my files", .documents), ("my history", .done), ("my chats", .chats),
        ("My recovery key", .recovery), ("my permissions", .access), ("What can Claude see?", .access),
    ])
    func mine(message: String, kind: ThingKind) {
        #expect(Thing.matching(message)?.kind == kind)
    }

    @Test("the cards have the web's names, groups and order")
    func names() {
        #expect(Thing.all.filter { $0.group == .now }.map(\.title)
            == ["My day", "Waiting for you", "Bills and dates", "Replies you owe"])
        #expect(Thing.all.filter { $0.group == .find }.map(\.title)
            == ["Documents", "Money", "What eido did", "Past chats"])
        #expect(Thing.all.filter { $0.group == .change }.map(\.title) == ["Who gets what", "Clean a text", "Hidden names", "Connections", "Routines"])
    }

    @Test("the search in Everything finds every word, across a thing's title, phrases and words")
    func search() {
        #expect(Thing.search("gma").map(\.kind) == [.connections])
        #expect(Thing.search("dark theme").map(\.kind) == [.look])
        #expect(Thing.search("zebra").isEmpty)
    }

    @Test("the return key in Everything opens the one thing left, asks when none is, and never guesses")
    func returnKey() {
        #expect(EverythingView.onReturn("gma") == .open(.connections))
        #expect(EverythingView.onReturn("zebra") == .ask)
        // More than one thing holds this word.
        #expect(EverythingView.onReturn("search") == nil)
        #expect(EverythingView.onReturn("  ") == nil)
    }
}
