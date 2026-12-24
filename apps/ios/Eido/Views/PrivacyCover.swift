import SwiftUI
import UIKit

/// A plain cover over everything the app shows, sheets included, while `isUp`. It is a window of
/// its own, because a sheet or a full-screen card would sit above a cover drawn in the chat.
struct PrivacyCover: UIViewRepresentable {
    let isUp: Bool

    func makeUIView(context: Context) -> CoverAnchor { CoverAnchor() }

    func updateUIView(_ view: CoverAnchor, context: Context) { view.isUp = isUp }

    static func dismantleUIView(_ view: CoverAnchor, coordinator: ()) { view.isUp = false }
}

final class CoverAnchor: UIView {
    private var cover: UIWindow?
    /// Kept from when the view was last in a window: a full-screen card can take the view out of its
    /// window, and the cover must go up then too.
    private weak var scene: UIWindowScene?

    var isUp = false {
        didSet { if isUp != oldValue { update() } }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard let current = window?.windowScene else { return }
        scene = current
        if isUp, cover == nil { update() }
    }

    private func update() {
        guard isUp, let scene else {
            cover?.isHidden = true
            cover = nil
            return
        }
        let cover = UIWindow(windowScene: scene)
        // Above sheets, full-screen cards and alerts.
        cover.windowLevel = .alert + 1
        cover.isUserInteractionEnabled = false
        cover.rootViewController = UIHostingController(rootView: CoverView())
        cover.isHidden = false
        self.cover = cover
    }

    /// Whether the cover is on screen.
    var isCovering: Bool { cover?.isHidden == false }
}

private struct CoverView: View {
    var body: some View {
        ZStack {
            Palette.background.ignoresSafeArea()
            Circle().strokeBorder(Palette.ink, lineWidth: 6).frame(width: 44, height: 44)
        }
        .accessibilityHidden(true)
    }
}
