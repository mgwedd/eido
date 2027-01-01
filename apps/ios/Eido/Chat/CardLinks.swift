import SwiftUI

/// The places in an answer where eido wrote the address of a card, such as `(/?open=connections)`.
/// They become a link to that card. Nothing else in an answer is ever a link.
enum CardLinks {
    enum Piece: Equatable {
        case text(String)
        case card(ThingRef)
        /// A card that only eido on the Mac has.
        case elsewhere
    }

    private static let scheme = "eido-card"

    private static var address: Regex<(Substring, Substring, Substring)> {
        #/\(/\?open=([a-z-]+)((?:&[a-z]+=[^&()\s]+)*)\)/#
    }

    static func pieces(_ text: String) -> [Piece] {
        var pieces: [Piece] = []
        var cursor = text.startIndex
        for match in text.matches(of: address) {
            if cursor < match.range.lowerBound { pieces.append(.text(String(text[cursor..<match.range.lowerBound]))) }
            pieces.append(card(String(match.output.1), String(match.output.2)))
            cursor = match.range.upperBound
        }
        if cursor < text.endIndex { pieces.append(.text(String(text[cursor...]))) }
        return pieces
    }

    private static func card(_ name: String, _ query: String) -> Piece {
        guard let kind = ThingKind(rawValue: name) else { return .elsewhere }
        var params: [String: String] = [:]
        for part in query.split(separator: "&") {
            let sides = part.split(separator: "=", maxSplits: 1).map(String.init)
            guard sides.count == 2, let value = sides[1].removingPercentEncoding else { continue }
            params[sides[0]] = value
        }
        return .card(ThingRef(kind, params))
    }

    /// The text with its links, to be shown by `AnswerText`.
    static func styled(_ text: String) -> AttributedString {
        var whole = AttributedString()
        for piece in pieces(text) {
            switch piece {
            case .text(let words): whole.append(AttributedString(words))
            case .elsewhere: whole.append(AttributedString("(in eido on your Mac)"))
            case .card(let ref):
                var link = AttributedString("open it")
                link.link = url(ref)
                link.underlineStyle = Text.LineStyle.single
                whole.append(AttributedString("("))
                whole.append(link)
                whole.append(AttributedString(")"))
            }
        }
        return whole
    }

    /// The text without the addresses, for reading aloud.
    static func spoken(_ text: String) -> String {
        var spoken = ""
        for piece in pieces(text) {
            if case .text(let words) = piece {
                spoken += words
            } else if spoken.hasSuffix(" ") {
                spoken.removeLast()
            }
        }
        return spoken
    }

    static func url(_ ref: ThingRef) -> URL? {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.host = ref.kind.rawValue
        if !ref.params.isEmpty {
            parts.queryItems = ref.params.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        return parts.url
    }

    static func ref(_ url: URL) -> ThingRef? {
        guard url.scheme == scheme, let kind = url.host().flatMap(ThingKind.init(rawValue:)) else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return ThingRef(kind, Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first }))
    }
}

/// An answer's words. A link in them opens a card over the chat, and nothing in them leaves the app.
struct AnswerText: View {
    let text: AttributedString
    let session: Session
    @ScaledMetric(relativeTo: .body) private var lineSpacing: CGFloat = 4

    init(_ text: AttributedString, session: Session) {
        self.text = text
        self.session = session
    }

    init(_ text: String, session: Session) { self.init(CardLinks.styled(text), session: session) }

    var body: some View {
        Text(text)
            .lineSpacing(lineSpacing)
            .foregroundStyle(Palette.ink)
            .tint(Palette.ink)
            .environment(\.openURL, OpenURLAction { url in
                if let ref = CardLinks.ref(url) { session.chat.show(ref) }
                return .handled
            })
    }
}
