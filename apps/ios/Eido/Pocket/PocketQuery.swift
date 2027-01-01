import Foundation

/// Turns what the owner typed into a query for the copy's search index. Each word goes in as quoted
/// text, so nothing typed is ever read as part of the query language.
enum PocketQuery {
    static let mostWords = 12
    static let mostLetters = 64

    /// Every word has to be there, in any order and any of the fields. The last one may be only begun.
    /// Nil when there is no word in it.
    static func match(_ typed: String) -> String? {
        let words = typed.split(whereSeparator: \.isWhitespace).filter(hasWord).prefix(mostWords)
        guard !words.isEmpty else { return nil }
        return words.enumerated().map { index, word in
            let end = index == words.count - 1 ? "*" : ""
            let forms = spellings(String(word.prefix(mostLetters))).map { quoted($0) + end }
            return forms.count == 1 ? forms[0] : "(" + forms.joined(separator: " OR ") + ")"
        }.joined(separator: " AND ")
    }

    /// The index takes accents off letters, but keeps "ß" apart from "ss", so either finds the other.
    private static func spellings(_ word: String) -> [String] {
        let word = word.lowercased()
        let others = [
            word.replacingOccurrences(of: "ss", with: "ß"), word.replacingOccurrences(of: "ß", with: "ss"),
        ]
        return [word] + others.filter { $0 != word }
    }

    private static func quoted(_ word: String) -> String {
        "\"" + word.replacingOccurrences(of: "\0", with: "").replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }

    /// Whether the index sees a word in it. It takes letters and digits and drops all else, and a word it
    /// drops whole would match nothing.
    private static func hasWord(_ text: Substring) -> Bool {
        text.unicodeScalars.contains { scalar in
            switch scalar.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
                 .decimalNumber, .letterNumber, .otherNumber, .privateUse: true
            default: false
            }
        }
    }
}
