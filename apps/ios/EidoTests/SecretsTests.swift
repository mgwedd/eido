import Foundation
import SwiftUI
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

    @Test("every copy goes through the one place that knows which text is private")
    func onlyOnePasteboard() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Eido")
        let files = try #require(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
            .compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(files.count > 100)
        let direct = try files.filter { try String(contentsOf: $0, encoding: .utf8).contains("UIPasteboard") }
        #expect(direct.map(\.lastPathComponent) == ["Pasteboard.swift"])
    }

    @Test("\"Copied\" stands only beside the text that was copied")
    func copyMark() {
        var mark = CopyMark()
        #expect(!mark.isOn("pnpm stack:doctor"))
        mark.copied("pnpm stack:doctor")
        #expect(mark.isOn("pnpm stack:doctor"))
        #expect(!mark.isOn("pnpm stack:install"))
    }

    @Test("a session, a recovery key and the setup are covered in the app switcher, and Face ID hides nothing in use")
    func covered() {
        let ready = Phase.ready(until: .distantFuture)
        for phase in [ready, .recoveryKey("K"), .enrolment] {
            #expect(RootView.isCovered(phase, scene: .background, isSigning: true))
            #expect(!RootView.isCovered(phase, scene: .active, isSigning: false))
        }
        #expect(RootView.isCovered(ready, scene: .inactive, isSigning: false))
        #expect(!RootView.isCovered(ready, scene: .inactive, isSigning: true))
        #expect(!RootView.isCovered(.enrolment, scene: .inactive, isSigning: false))
        #expect(RootView.isCovered(.locked, scene: .background, isSigning: false))
        #expect(!RootView.isCovered(.locked, scene: .inactive, isSigning: false))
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
        // While it waits for the gate's word with the app in front, nothing under it can be tapped.
        anchor.isWaiting = true
        anchor.isUp = true
        #expect(!anchor.letsTouchesThrough)
        anchor.isWaiting = false
        #expect(anchor.isCovering)
        #expect(anchor.letsTouchesThrough)
        anchor.isUp = false
    }

    @Test("only the system's own keyboards take what is typed in the app")
    func keyboards() {
        #expect(!PushAppDelegate().application(.shared, shouldAllowExtensionPointIdentifier: .keyboard))
    }
}
