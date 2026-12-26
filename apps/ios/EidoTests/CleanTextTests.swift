import Foundation
import Testing

@testable import Eido

/// The cleaner's strings: joining by UTF-16 offsets and cutting a text up for the screen.
struct CleanTextTests {
    static func detail(
        _ n: Int, _ kind: CleanDetail.Kind, _ type: String, _ value: String, _ spans: [(Int, Int)], at: Int
    ) -> CleanDetail {
        CleanDetail(
            n: n, kind: kind, type: type, value: value, spans: spans.map { CleanSpan(from: $0.0, to: $0.1) }, at: at)
    }

    private func clean(_ text: String, _ details: [CleanDetail], hiding: Set<Int>) -> String {
        let source = CleanSource(text)
        let pieces = CleanText.pieces(length: source.count, details: details) { hiding.contains($0.n) }
        return CleanText.joined(pieces, of: source, letters: "WXV")
    }

    @Test("a hidden detail is replaced everywhere, and what is shown stays to the letter")
    func replacesEverywhere() {
        let text = "Ada paid $5. Ask Ada."
        let details = [
            Self.detail(1, .people, "Person", "Ada", [(0, 3), (17, 20)], at: 500),
            Self.detail(2, .amounts, "Amount", "$5", [(9, 11)], at: 400),
        ]
        #expect(clean(text, details, hiding: [1]) == "[Person WXV1] paid $5. Ask [Person WXV1].")
        #expect(clean(text, details, hiding: [2]) == "Ada paid [Amount WXV2]. Ask Ada.")
        #expect(clean(text, details, hiding: []) == text)
    }

    @Test("offsets count UTF-16 units, past emoji and accents of their own")
    func utf16() {
        // Two units for the wave, eleven for the family, and "e" with an accent of its own.
        let text = "\u{1F44B} \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466} Rene\u{301}e owes \u{20AC}5"
        let details = [
            Self.detail(1, .people, "Person", "Rene\u{301}e", [(15, 21)], at: 500),
            Self.detail(2, .amounts, "Amount", "\u{20AC}5", [(27, 29)], at: 400),
        ]
        #expect(CleanSource(text).fits(details))
        #expect(
            clean(text, details, hiding: [1, 2])
                == "\u{1F44B} \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466} [Person WXV1] owes [Amount WXV2]")
    }

    @Test("an answer with places outside the text, or inside a character's code, does not fit", arguments: [
        [(0, 9)], [(3, 3)], [(5, 4)], [(1, 2)], [(0, 1)], [(-1, 2)], [],
    ])
    func doesNotFit(spans: [(Int, Int)]) {
        // The wave is units 0 and 1.
        let source = CleanSource("\u{1F44B} hello")
        #expect(source.fits([Self.detail(1, .people, "Person", "x", [(3, 8)], at: 0)]))
        #expect(!source.fits([Self.detail(1, .people, "Person", "x", spans, at: 0)]))
    }

    @Test("a hidden private sentence covers the details in it, and only its own stand-in shows")
    func sentence() {
        let text = "Hi. My surgery is on Friday. Bye."
        let details = [
            Self.detail(1, .sensitive, "Private sentence", "My surgery is on Friday.", [(4, 28)], at: 200),
            Self.detail(2, .when, "Date", "Friday", [(21, 27)], at: 600),
        ]
        #expect(clean(text, details, hiding: [1, 2]) == "Hi. [Private sentence WXV1] Bye.")
        #expect(clean(text, details, hiding: [2]) == "Hi. My surgery is on [Date WXV2]. Bye.")
        let pieces = CleanText.pieces(length: 33, details: details) { _ in true }
        #expect(CleanText.standIns(in: pieces).map(\.n) == [1])
        // Nobody hid the date by itself, yet it is not in the clean text.
        let onlySentence = CleanText.pieces(length: 33, details: details) { $0.n == 1 }
        #expect(CleanText.standing(of: details[1], in: onlySentence) == .inHiddenSentence)
        let nothing = CleanText.pieces(length: 33, details: details) { _ in false }
        #expect(CleanText.standing(of: details[1], in: nothing) == .shown)
    }

    @Test("where two hidden places only partly overlap, nothing of either shows")
    func partialOverlap() {
        let details = [
            Self.detail(1, .sensitive, "Private sentence", "abcdef", [(0, 6)], at: 200),
            Self.detail(2, .people, "Person", "efgh", [(4, 8)], at: 500),
        ]
        #expect(clean("abcdefgh ij", details, hiding: [1, 2]) == "[Private sentence WXV1][Person WXV2] ij")
    }

    @Test("a password's stand-in says it was removed and has no number")
    func password() {
        let details = [Self.detail(0, .secret, "Detail", "", [(8, 13)], at: 0)]
        #expect(clean("Code is 88419.", details, hiding: [0]) == "Code is [password removed].")
    }

    @Test("the drawn text is the clean text, with words, shown details and stand-ins to tap")
    func runs() {
        let text = "Ask \u{201C}Kai\u{201D}, Ada's friend \u{2014} $5"
        let source = CleanSource(text)
        let details = [
            Self.detail(1, .people, "Person", "Ada", [(11, 14)], at: 500),
            Self.detail(2, .amounts, "Amount", "$5", [(26, 28)], at: 400),
        ]
        let pieces = CleanText.pieces(length: source.count, details: details) { $0.n == 2 }
        let runs = CleanText.runs(pieces, of: source, details: details, letters: "WXV")
        #expect(runs.map(\.text).joined() == "Ask \u{201C}Kai\u{201D}, Ada's friend \u{2014} [Amount WXV2]")
        // The marks around Kai are not part of the word, and the "'s" of Ada is no word.
        #expect(runs.filter { $0.kind != .plain }.map(\.kind) == [
            .word(from: 0, to: 3), .word(from: 5, to: 8), .shown(n: 1), .word(from: 17, to: 23), .standIn(n: 2),
        ])
    }

    @Test("a tap's address holds places only and reads back, and any other address is no tap")
    func addresses() throws {
        #expect(CleanText.address(of: .word(from: 5, to: 8))?.absoluteString == "cleantap:word/5/8")
        #expect(CleanText.address(of: .standIn(n: 0)) == nil)
        #expect(CleanText.tap(try #require(URL(string: "cleantap:word/5/8"))) == .word(from: 5, to: 8))
        #expect(CleanText.tap(try #require(URL(string: "cleantap:detail/12"))) == .detail(n: 12))
        #expect(CleanText.tap(try #require(URL(string: "https://example.com/word/5/8"))) == nil)
    }

    @Test("a long text is cut after lines, never inside a detail, and nothing is lost")
    func chunks() {
        // Lines end after 4, 8 and 12. A detail lies over the second line end.
        let source = CleanSource("aaa\nbbb\nccc\nddd")
        let details = [Self.detail(1, .contact, "Address", "bb\nc", [(5, 9)], at: 300)]
        #expect(CleanText.chunks(of: source, details: [], short: 3) == [0..<4, 4..<8, 8..<12, 12..<15])
        #expect(CleanText.chunks(of: source, details: details, short: 3) == [0..<4, 4..<12, 12..<15])
    }

    @Test("one endless line is cut after a word")
    func endlessLine() {
        #expect(CleanText.chunks(of: CleanSource("aa bb cc dd"), details: [], short: 2, long: 5) == [0..<6, 6..<11])
    }

    @Test("the dial says what it hides at each stop", arguments: [
        (0.0, "Passwords only"), (49, "Passwords only"), (100, "Passwords, numbers"),
        (300, "Passwords, numbers, private matters, contacts"),
        (600, "Passwords, numbers, private matters, contacts, amounts, people, places, dates"),
    ])
    func dialWords(dial: Double, words: String) {
        #expect(CleanText.hidden(at: dial) == words)
    }
}
