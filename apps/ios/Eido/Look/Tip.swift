import SwiftUI

/// A short explanation behind a small mark, opened with a tap. What someone must know before they
/// approve something is never in one of these: that stays on the screen.
struct Tip: View {
    /// What the tip is about, for VoiceOver: "About this address".
    let about: String
    let text: String
    @State private var isShown = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button { isShown = true } label: {
            Image(systemName: "info.circle")
                .foregroundStyle(Palette.muted)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(about)
        .popover(isPresented: $isShown) {
            if typeSize.isAccessibilitySize {
                // Too long for a bubble at these sizes, so it is a sheet that scrolls.
                ScrollView { words.frame(maxWidth: .infinity, alignment: .leading) }
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
                    .presentationCompactAdaptation(.sheet)
            } else {
                words
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 300)
                    .presentationCompactAdaptation(.popover)
            }
        }
    }

    private var words: some View {
        Text(text).font(.subheadline).foregroundStyle(Palette.ink).padding(16)
    }
}
