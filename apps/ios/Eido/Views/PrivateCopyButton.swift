import SwiftUI

/// Copies a secret the owner is shown, such as a recovery key. Such text is never selectable: the
/// system's own Copy would send it to the owner's other devices and leave it on the clipboard.
struct PrivateCopyButton: View {
    let title: String
    let text: String
    @State private var isCopied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(isCopied ? "Copied" : title, systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                SystemPasteboard().put(text, isPrivate: true)
                isCopied = true
            }
            .buttonStyle(.outline)
            if isCopied {
                Text(verbatim: SystemPasteboard.privateNote).font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
    }
}
