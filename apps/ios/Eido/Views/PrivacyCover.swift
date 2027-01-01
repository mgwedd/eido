import SwiftUI
import UIKit

/// A plain cover over everything the app shows, sheets included, while `isUp`. It is a window of
/// its own, because a sheet or a full-screen card would sit above a cover drawn in the chat.
struct PrivacyCover: UIViewRepresentable {
    let isUp: Bool
    /// The app is in front and waits for the gate's word. The cover then takes every touch, and says
    /// what it waits for when that takes a while.
    let isWaiting: Bool
    /// What can stand in for the Mac meanwhile. Nil when nothing can.
    var offer: CoverOffer?

    func makeUIView(context: Context) -> CoverAnchor { CoverAnchor() }

    func updateUIView(_ view: CoverAnchor, context: Context) {
        view.offer = offer
        view.isWaiting = isWaiting
        view.isUp = isUp
    }

    static func dismantleUIView(_ view: CoverAnchor, coordinator: ()) { view.isUp = false }
}

/// The copy on this iPhone, offered while the cover waits for the Mac.
struct CoverOffer: Equatable {
    /// "As of 9:40 this morning"
    let age: String
    /// Why the last try did not open it.
    let trouble: String?
    let open: @MainActor () -> Void

    static func == (first: CoverOffer, second: CoverOffer) -> Bool { first.age == second.age && first.trouble == second.trouble }
}

final class CoverAnchor: UIView {
    private var cover: UIWindow?
    /// Kept from when the view was last in a window: a full-screen card can take the view out of its
    /// window, and the cover must go up then too.
    private weak var scene: UIWindowScene?

    var isUp = false {
        didSet { if isUp != oldValue { update() } }
    }

    var isWaiting = false {
        didSet { if isWaiting != oldValue { showWaiting() } }
    }

    var offer: CoverOffer? {
        didSet { if offer != oldValue { showWaiting() } }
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
        // The look that was chosen in the app, which a window of its own does not take over.
        cover.overrideUserInterfaceStyle = traitCollection.userInterfaceStyle
        self.cover = cover
        showWaiting()
        cover.isHidden = false
    }

    private func showWaiting() {
        guard let cover else { return }
        cover.isUserInteractionEnabled = isWaiting
        // What is under the cover is not read out either.
        cover.accessibilityViewIsModal = isWaiting
        if let hosting = cover.rootViewController as? UIHostingController<CoverView> {
            hosting.rootView = CoverView(isWaiting: isWaiting, offer: offer)
        } else {
            cover.rootViewController = UIHostingController(rootView: CoverView(isWaiting: isWaiting, offer: offer))
        }
    }

    /// Whether the cover is on screen.
    var isCovering: Bool { cover?.isHidden == false }
    /// Whether what is under the cover can be touched.
    var letsTouchesThrough: Bool { cover?.isUserInteractionEnabled != true }
}

private struct CoverView: View {
    let isWaiting: Bool
    let offer: CoverOffer?
    @State private var isSlow = false

    static let waiting = "Waiting for your Mac. Check that Tailscale is connected."

    var body: some View {
        ZStack {
            Palette.background.ignoresSafeArea()
            Circle().strokeBorder(Palette.ink, lineWidth: 6).frame(width: 44, height: 44)
                .accessibilityHidden(true)
            if isSlow {
                VStack(spacing: 12) {
                    Text(verbatim: Self.waiting).foregroundStyle(Palette.secondary)
                    if let offer {
                        if let trouble = offer.trouble { Text(verbatim: trouble).foregroundStyle(Palette.secondary) }
                        Button("Open the copy", systemImage: Biometry.here.symbol, action: offer.open).buttonStyle(.primaryWide)
                        Text(verbatim: offer.age).font(.footnote).foregroundStyle(Palette.muted)
                    }
                }
                .multilineTextAlignment(.center)
                .padding(24)
                .frame(maxHeight: .infinity, alignment: .bottom)
            }
        }
        .task(id: isWaiting) {
            isSlow = false
            guard isWaiting else { return }
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            isSlow = true
            AccessibilityNotification.Announcement(Self.waiting).post()
        }
    }
}
