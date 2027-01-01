import SwiftUI
import UIKit

/// Shows the copy in a window of its own. What the app showed stays under it with its sheets and its
/// half-written words, and is there again when the window goes.
struct AwayWindow: UIViewRepresentable {
    let away: AwayModel
    let isUp: Bool
    let appearance: Appearance

    func makeUIView(context: Context) -> AwayAnchor { AwayAnchor() }

    func updateUIView(_ view: AwayAnchor, context: Context) {
        view.style = appearance.interfaceStyle
        view.make = { [away] in UIHostingController(rootView: AwayView(away: away).tint(Palette.ink)) }
        view.isUp = isUp
    }

    static func dismantleUIView(_ view: AwayAnchor, coordinator: ()) { view.isUp = false }
}

extension Appearance {
    var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: .unspecified
        case .light: .light
        case .dark: .dark
        }
    }
}

final class AwayAnchor: UIView {
    private var shown: UIWindow?
    /// As for the privacy cover: a full-screen card can take this view out of its window.
    private weak var scene: UIWindowScene?
    private weak var below: UIWindow?

    var make: (() -> UIViewController)?
    var style = UIUserInterfaceStyle.unspecified {
        didSet { shown?.overrideUserInterfaceStyle = style }
    }
    var isUp = false {
        didSet { if isUp != oldValue { update() } }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard let window, let current = window.windowScene else { return }
        scene = current
        below = window
        if isUp, shown == nil { update() }
    }

    private func update() {
        guard isUp, let scene, let make else {
            shown?.isHidden = true
            shown = nil
            below?.accessibilityElementsHidden = false
            // The keyboard belongs to the app's own window again.
            below?.makeKey()
            return
        }
        let window = UIWindow(windowScene: scene)
        // Over everything the app shows, and under the privacy cover.
        window.windowLevel = .normal + 1
        window.overrideUserInterfaceStyle = style
        let content = make()
        window.rootViewController = content
        // Solid from the start: what it stands over may be a session that waits for the gate's word.
        window.backgroundColor = UIColor(Palette.background)
        // What is under it is not read out, and the app's window under it is taken out of the accessibility
        // elements too: by the first line alone the chat is still among what the interface tests walk.
        window.accessibilityViewIsModal = true
        below?.accessibilityElementsHidden = true
        shown = window
        window.makeKeyAndVisible()
        guard !UIAccessibility.isReduceMotionEnabled else { return }
        content.view.alpha = 0
        UIView.animate(withDuration: 0.28) { content.view.alpha = 1 }
    }

    /// Whether the copy is on screen.
    var isShowing: Bool { shown?.isHidden == false }
}
