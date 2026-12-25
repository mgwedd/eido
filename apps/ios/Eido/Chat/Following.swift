import SwiftUI

/// The question or card whose end the chat keeps in view while more is written. Nothing is followed
/// while the owner scrolls, or reads further up.
struct Following: Equatable {
    /// Closer to the end than this still counts as being there: a few lines may arrive under a finger.
    static let slack: CGFloat = 80

    var item: ChatModel.Item.ID?

    /// The chat started or stopped moving. `left` is how much of it lies below what shows, and `last`
    /// is what it ends with.
    mutating func scrolled(from old: ScrollPhase, to new: ScrollPhase, left: CGFloat, last: ChatModel.Item.ID?) {
        // The app moved the chat itself, which changes nothing about what the owner reads.
        if new == .animating || (new == .idle && old == .animating) { return }
        item = new == .idle && left <= Self.slack ? last : nil
    }
}
