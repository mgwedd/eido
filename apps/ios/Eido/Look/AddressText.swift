import SwiftUI

/// Words that may hold an email or web address. Where the system has to break a long one it writes a hyphen,
/// which then looks like a part of the address. This gives it places to break that need none.
struct AddressText: View {
    let text: String
    @Environment(\.dynamicTypeSize) private var typeSize

    init(_ text: String) { self.text = text }

    var body: some View {
        // In the largest sizes even one part of an address can be wider than the page.
        Text(verbatim: Self.breaking(text, anywhere: typeSize.isAccessibilitySize)).accessibilityLabel(text)
    }

    private static let place = "\u{200B}"

    /// The text with a place to break after each part of an address, or after each letter of one. The
    /// places have no width and no look, and everything else stays as it is.
    static func breaking(_ text: String, anywhere: Bool) -> String {
        text.split(separator: " ", omittingEmptySubsequences: false).map { word in
            guard word.contains("@") || word.dropLast().contains(".") && word.contains(where: \.isLetter) else { return String(word) }
            return word.map { $0.isLetter && !anywhere || $0.isNumber && !anywhere ? String($0) : "\($0)\(place)" }.joined()
        }.joined(separator: " ")
    }
}
