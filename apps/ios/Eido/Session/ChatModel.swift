import Foundation
import Observation

/// The one chat: questions and answers, and the cards opened among them, in the order they came.
/// Opening a card asks the model nothing.
@MainActor
@Observable
final class ChatModel {
    struct Card: Identifiable, Equatable {
        let id: Int
        let ref: ThingRef
        /// What the owner typed or tapped to open it, shown as their message.
        let asked: String?
        /// The question it was opened after. Nil: before any.
        let after: AskModel.Entry.ID?
        /// The same card was opened again further down, so this one is one line.
        var isFolded = false
    }

    struct Item: Identifiable {
        enum Content { case entry(AskModel.Entry), card(Card) }
        enum ID: Hashable { case entry(UUID), card(Int) }
        let content: Content

        var id: ID {
            switch content {
            case .entry(let entry): .entry(entry.id)
            case .card(let card): .card(card.id)
            }
        }
    }

    /// More cards than this and the oldest leave the chat.
    static let maxCards = 40

    private(set) var cards: [Card] = []
    /// The thing open over the chat, at full size.
    var full: ThingRef?
    var isEverythingShown = false

    private let ask: AskModel
    private let outside: OutsideModel?
    private var nextId = 0

    init(ask: AskModel, outside: OutsideModel? = nil) {
        self.ask = ask
        self.outside = outside
    }

    /// The chat from the top. A card stays right after the question it was opened after; one whose
    /// question left with an older chat stays at the end.
    var items: [Item] {
        let known = Set(ask.entries.map(\.id))
        var items = cards.filter { $0.after == nil }.map { Item(content: .card($0)) }
        for entry in ask.entries {
            items.append(Item(content: .entry(entry)))
            items += cards.filter { $0.after == entry.id }.map { Item(content: .card($0)) }
        }
        return items + cards.filter { card in card.after.map { !known.contains($0) } ?? false }
            .map { Item(content: .card($0)) }
    }

    /// Opens a card at the end of the chat, and folds an earlier copy of it.
    func open(_ ref: ThingRef, asked: String? = nil) {
        full = nil
        isEverythingShown = false
        for index in cards.indices where cards[index].ref == ref { cards[index].isFolded = true }
        nextId += 1
        cards.append(Card(id: nextId, ref: ref, asked: asked, after: ask.entries.last?.id))
        if cards.count > Self.maxCards { cards.removeFirst(cards.count - Self.maxCards) }
    }

    /// Opens a thing over the chat.
    func show(_ ref: ThingRef) {
        isEverythingShown = false
        full = ref
    }

    /// `send`, saying whether the owner is done typing: what could not go yet is still being written.
    func sendTyped() -> Bool {
        let couldSend = ask.canSend
        send()
        return couldSend || ask.draft.isEmpty
    }

    /// Sends what is typed. A plain phrase such as "what's waiting" opens its card; anything else
    /// is a question. It stays in the box while the owner is asked about an outside AI it could reach.
    func send() {
        let typed = ask.trimmedDraft
        if let thing = Thing.matching(typed) {
            ask.draft = ""
            open(ThingRef(thing.kind), asked: typed)
        } else if ask.canSend, outside?.holds({ [ask] in ask.send() }) != true {
            ask.send()
        }
    }
}
