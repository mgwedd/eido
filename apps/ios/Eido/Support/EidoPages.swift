import SwiftUI

/// eido's own pages on the web, which open in the browser. The demo opens nothing else.
enum EidoPages {
    static let privacy = "https://github.com/mgwedd/eido/blob/main/docs/privacy.md"
    static let support = "https://github.com/mgwedd/eido/blob/main/docs/support.md"

    /// Whether the demo may open an address: one of these pages, or a screen of the iPhone's settings.
    static func opensInDemo(_ address: URL) -> Bool {
        guard let scheme = address.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return true }
        return [privacy, support].contains(address.absoluteString)
    }
}

/// The two pages, small, for the first screen: what happens with what eido knows, and where to get help.
struct HelpLinks: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        RowOrStack(spacing: 8, stackSpacing: 0, stackAlignment: .center) {
            link("Privacy", EidoPages.privacy)
            link("Help", EidoPages.support)
        }
        .frame(maxWidth: .infinity)
    }

    private func link(_ title: String, _ address: String) -> some View {
        Button { if let page = URL(string: address) { openURL(page) } } label: {
            Text(title)
                .font(.footnote)
                .underline()
                .foregroundStyle(Palette.muted)
                .padding(.horizontal, 10)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isLink)
        .accessibilityHint("Opens in your browser")
    }
}

extension View {
    /// Nothing leaves the demo: an address of another site opens nowhere, whatever button it is behind.
    /// Those buttons say so themselves; this holds for one that forgets to.
    func demoLinks(_ isDemo: Bool) -> some View {
        environment(\.openURL, OpenURLAction { address -> OpenURLAction.Result in
            if isDemo, !EidoPages.opensInDemo(address) { return .discarded }
            return .systemAction
        })
    }
}
