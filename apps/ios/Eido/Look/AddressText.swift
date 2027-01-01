import SwiftUI

/// Words that may hold an email or web address. Where the system has to break a long one it writes a hyphen,
/// which then looks like a part of the address. This gives it places to break that need none.
struct AddressText: View {
    let text: String
    /// In the largest sizes, breaks after the parts where each of them fits on a line, and only else
    /// anywhere. For lists: on an approval an address breaks anywhere, so no hyphen can come into it.
    var keepsParts = false
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ text: String, keepsParts: Bool = false) {
        self.text = text
        self.keepsParts = keepsParts
    }

    var body: some View {
        // In the largest sizes even one part of an address can be wider than the page.
        let parts = keepsParts && typeSize.isAccessibilitySize ? AddressBreaks.parts(of: text) : []
        if parts.isEmpty {
            words(anywhere: typeSize.isAccessibilitySize)
        } else {
            ViewThatFits(in: .horizontal) {
                ZStack(alignment: .topLeading) {
                    // Only measured: the widest part says how much room this one asks for.
                    ZStack {
                        ForEach(parts.indices, id: \.self) { Text(verbatim: parts[$0]) }
                    }
                    .fixedSize()
                    .hidden()
                    words(anywhere: false).frame(idealWidth: 0, alignment: .leading)
                }
                words(anywhere: true)
            }
        }
    }

    private func words(anywhere: Bool) -> some View {
        Text(verbatim: AddressBreaks.adding(to: text, anywhere: anywhere)).accessibilityLabel(text)
    }
}

/// Not a part of the view, so that it runs on any thread.
enum AddressBreaks {
    private static let place = "\u{200B}"

    private static func isAddress(_ word: Substring) -> Bool {
        word.contains("@") || word.dropLast().contains(".") && word.contains(where: \.isLetter)
    }

    /// The pieces that addresses in the text fall into when they break only after their parts.
    static func parts(of text: String) -> [String] {
        text.split(whereSeparator: \.isWhitespace).filter(isAddress).flatMap { word in
            adding(to: String(word), anywhere: false).split(separator: Character(place)).map(String.init)
        }
    }

    /// The text with a place to break after each part of an address, or after each letter of one. The
    /// places have no width and no look, and everything else stays as it is.
    static func adding(to text: String, anywhere: Bool) -> String {
        text.split(separator: " ", omittingEmptySubsequences: false).map { word in
            guard isAddress(word) else {
                return String(word)
            }
            return word.map { !anywhere && ($0.isLetter || $0.isNumber) ? String($0) : "\($0)\(place)" }.joined()
        }.joined(separator: " ")
    }
}
