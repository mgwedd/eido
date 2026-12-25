import Foundation
import SwiftUI
import Testing

@testable import Eido

struct FollowingTests {
    private let asked = ChatModel.Item.ID.entry(UUID())
    private let card = ChatModel.Item.ID.card(7)

    @Test("a finger on the chat stops it from following")
    func held() {
        var following = Following(item: asked)
        following.scrolled(from: .idle, to: .interacting, left: 0, last: asked)
        #expect(following.item == nil)
    }

    @Test("reading further up is left alone, and coming back to the end follows it again")
    func readsAndReturns() {
        var following = Following(item: asked)
        following.scrolled(from: .decelerating, to: .idle, left: 400, last: card)
        #expect(following.item == nil)
        following.scrolled(from: .decelerating, to: .idle, left: 30, last: card)
        #expect(following.item == card)
    }

    @Test("the chat's own motion changes nothing about what is followed")
    func ownMotion() {
        var following = Following(item: asked)
        following.scrolled(from: .idle, to: .animating, left: 400, last: card)
        following.scrolled(from: .animating, to: .idle, left: 400, last: card)
        #expect(following.item == asked)
        // A card that was opened is read from its top, though the chat may end just below it.
        following.item = nil
        following.scrolled(from: .animating, to: .idle, left: 0, last: card)
        #expect(following.item == nil)
    }
}
