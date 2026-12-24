import UIKit
import UniformTypeIdentifiers

/// Where a copied text goes.
@MainActor
protocol CleanPasteboard {
    /// `isPrivate`: the text holds real details, so it stays on this iPhone and goes after a while.
    func put(_ text: String, isPrivate: Bool)
}

struct SystemPasteboard: CleanPasteboard {
    /// How long a text with real details in it stays on the clipboard.
    static let privateFor: TimeInterval = 10 * 60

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
