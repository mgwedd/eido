import Foundation
import Testing

@testable import Eido

struct AskPresentationTests {
    private func answer(text: String, tags: [String] = ["M1"], figures: [AskAnswer.Figure] = []) -> AskAnswer {
        AskAnswer(
            status: .answered, answer: text,
            citations: tags.map {
                AskAnswer.Citation(
                    tag: $0, documentId: "d", source: "mail", sourceRef: "r", title: nil,
                    occurredAt: nil, injectionSuspected: false)
            },
            coverage: AskAnswer.Coverage(searched: 120, matched: 4, readInFull: 2, label: "label"),
            figures: figures, possiblyTruncated: false, reason: nil)
    }

    @Test("a cited tag becomes its own part, with prose around it")
    func partsSplit() {
        let parts = AskPresentation.parts(of: answer(text: "Due Friday [M1] and paid."))
        #expect(parts == [
            .init(text: "Due Friday ", tag: nil), .init(text: "[M1]", tag: "M1"), .init(text: " and paid.", tag: nil),
        ])
    }

    @Test("bracketed text that is not a cited tag stays prose")
    func uncitedTag() {
        let parts = AskPresentation.parts(of: answer(text: "See [M9] and [note]."))
        #expect(parts == [.init(text: "See [M9] and [note].", tag: nil)])
    }

    @Test("an answer made only of a tag has no empty prose parts")
    func onlyTag() {
        #expect(AskPresentation.parts(of: answer(text: "[M1]")) == [.init(text: "[M1]", tag: "M1")])
    }

    @Test("only figures that name their coverage field and match its value are counts")
    func figures() {
        let matched = AskAnswer.Figure(key: .matched, value: 4, location: "/coverage/matched")
        let wrongValue = AskAnswer.Figure(key: .searched, value: 999, location: "/coverage/searched")
        let wrongPlace = AskAnswer.Figure(key: .readInFull, value: 2, location: "/answer")
        let result = answer(text: "x", figures: [matched, wrongValue, wrongPlace])
        #expect(AskPresentation.computedFigures(of: result) == [matched])
    }

    @Test("figure labels")
    func figureLabels() {
        #expect(AskPresentation.label(for: .matched) == "Matched")
        #expect(AskPresentation.label(for: .searched) == "Searched")
        #expect(AskPresentation.label(for: .readInFull) == "Read in full")
    }

    @Test("a citation is labelled by its title, else its source")
    func citationLabel() {
        func citation(_ title: String?) -> AskAnswer.Citation {
            .init(tag: "M1", documentId: "d", source: "mail", sourceRef: "r", title: title,
                  occurredAt: nil, injectionSuspected: false)
        }
        #expect(AskPresentation.label(for: citation("Invoice 42")) == "Invoice 42")
        #expect(AskPresentation.label(for: citation("")) == "mail")
        #expect(AskPresentation.label(for: citation(nil)) == "mail")
    }

    @Test("match markers become bold runs and never show")
    func highlight() {
        let snippet = "pay the \u{E000}invoice\u{E001} by Friday"
        let text = AskPresentation.highlighted(snippet: snippet)
        #expect(String(text.characters) == "pay the invoice by Friday")
        let bold = text.runs.filter { $0.inlinePresentationIntent == .stronglyEmphasized }.map { String(text[$0.range].characters) }
        #expect(bold == ["invoice"])
    }

    @Test("a snippet without markers is plain")
    func plainSnippet() {
        let text = AskPresentation.highlighted(snippet: "no match here")
        #expect(text.runs.allSatisfy { $0.inlinePresentationIntent == nil })
    }

    @Test("the response decodes, including no_match")
    func decodes() throws {
        let json = #"""
        {"status":"no_match","answer":"","citations":[],"coverage":{"searched":0,"matched":0,"readInFull":0,"label":"none"},"figures":[],"possiblyTruncated":true,"reason":"nothing"}
        """#
        let result = try JSONDecoder().decode(AskAnswer.self, from: Data(json.utf8))
        #expect(result.status == .noMatch)
        #expect(result.possiblyTruncated)
        #expect(result.reason == "nothing")
    }
}
