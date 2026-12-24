import SwiftUI

/// A short explanation behind a small mark, opened with a tap. What someone must know before they
/// approve something is never in one of these: that stays on the screen.
struct Tip: View {
    /// What the tip is about, for VoiceOver: "About this address".
    let about: String
    let text: String
    @State private var isShown = false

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
            Text(text)
                .font(.subheadline)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(16)
                .frame(maxWidth: 300)
                .presentationCompactAdaptation(.popover)
        }
    }
}
