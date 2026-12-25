import SwiftUI

/// eido's own mark, as on the app's icon: the one thing on screen while it opens, and the head of the
/// first and the locked screen.
struct RingMark: View {
    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 44

    var body: some View {
        Circle()
            .strokeBorder(Palette.ink, lineWidth: size * 3 / 22)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// A page with its buttons at the foot, in reach of the thumb and above the keyboard. In the largest
/// text sizes they come after the words instead, since they would leave the words no room.
struct OpeningPage<Content: View, Foot: View>: View {
    /// Where the words stand when they are shorter than the page.
    var anchor: UnitPoint = .top
    @ViewBuilder let content: Content
    @ViewBuilder let foot: Foot
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                content
                if typeSize.isAccessibilitySize { buttons }
            }
            .frame(maxWidth: .infinity)
            .padding(20)
        }
        .defaultScrollAnchor(anchor, for: .alignment)
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !typeSize.isAccessibilitySize {
                buttons
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .background(Palette.background)
            }
        }
        .background(Palette.background)
    }

    private var buttons: some View {
        VStack(spacing: 8) { foot }.frame(maxWidth: .infinity)
    }
}
