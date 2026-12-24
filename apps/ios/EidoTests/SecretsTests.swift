import Foundation
import Testing
import UIKit

@testable import Eido

/// Text that must not leave this iPhone by the system's own Copy or by the app switcher's picture.
@MainActor
struct SecretsTests {
    @Test("the screens that show a secret or real details offer no selection, whose Copy goes to other devices", arguments: [
        "Views/RecoveryKeyView.swift", "Settings/RecoveryCard.swift", "Settings/DevicesCard.swift", "Clean/CleanAnswer.swift",
    ])
    func notSelectable(file: String) throws {
        let source = try String(
            contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .appending(path: "Eido").appending(path: file),
            encoding: .utf8)
        #expect(!source.contains(".textSelection("))
    }

    @Test("the cover goes up while a full-screen card holds the view out of its window, and comes down again")
    func coverWithoutWindow() async throws {
        #expect(await waitUntil { !UIApplication.shared.connectedScenes.isEmpty })
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let anchor = CoverAnchor()
        window.addSubview(anchor)
        anchor.removeFromSuperview()
        anchor.isUp = true
        #expect(anchor.isCovering)
        anchor.isUp = false
        #expect(!anchor.isCovering)
    }
}
