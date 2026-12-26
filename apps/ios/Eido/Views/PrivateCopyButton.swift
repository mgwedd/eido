import SwiftUI

/// Which text was copied last, so that "Copied" never stands beside another one.
struct CopyMark: Equatable {
    private var text: String?

    mutating func copied(_ text: String) { self.text = text }
    func isOn(_ text: String) -> Bool { self.text == text }
}

/// Copies something private: a secret the owner is shown, such as a recovery key, or a reply. A secret
/// is never selectable: the system's own Copy would send it to the owner's other devices and leave it on
/// the clipboard.
struct PrivateCopyButton: View {
    let title: String
    let text: String
    @State private var mark = CopyMark()

    var body: some View {
        let isCopied = mark.isOn(text)
        VStack(alignment: .leading, spacing: 8) {
            Button(isCopied ? "Copied" : title, systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                SystemPasteboard().put(text, isPrivate: true)
                mark.copied(text)
            }
            .buttonStyle(.outline)
            if isCopied {
                Text(verbatim: SystemPasteboard.privateNote).font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
    }
}
