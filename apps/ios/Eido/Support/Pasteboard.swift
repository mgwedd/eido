import UIKit
import UniformTypeIdentifiers

/// Where a copied text goes.
@MainActor
protocol Pasteboard {
    /// `isPrivate`: the text holds real details or a secret, so it stays on this iPhone and goes after
    /// a while.
    func put(_ text: String, isPrivate: Bool)
}

struct SystemPasteboard: Pasteboard {
    /// How long a private text stays on the clipboard.
    static let privateFor: TimeInterval = 10 * 60
    /// What to tell the owner after a private copy.
    static let privateNote = "It stays on this iPhone and leaves the clipboard after 10 minutes."

    func put(_ text: String, isPrivate: Bool) {
        guard isPrivate else {
            UIPasteboard.general.string = text
            return
        }
        UIPasteboard.general.setItems(
            [[UTType.utf8PlainText.identifier: text]],
            options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(Self.privateFor)])
    }
}
