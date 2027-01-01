import Foundation
import Testing

@testable import Eido

struct AskPresentationTests {
    private func answer(
        text: String, tags: [String] = ["M1"], figures: [AskAnswer.Figure] = [], route: AskAnswer.Route? = nil
    ) -> AskAnswer {
        AskAnswer(
            status: .answered, answer: text,
            citations: tags.map {
                AskAnswer.Citation(
                    tag: $0, documentId: "d", source: "mail", sourceRef: "r", title: nil,
                    occurredAt: nil, injectionSuspected: false)
            },
            coverage: AskAnswer.Coverage(searched: 120, matched: 4, readInFull: 2, label: "label"),
            figures: figures, possiblyTruncated: false, reason: nil, route: route, followUps: nil)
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

    private func proposing(_ ceremony: String) throws -> AskAnswer {
        try JSONDecoder().decode(AskAnswer.self, from: Data(#"""
        {"status":"answered","answer":"Review the proposed change below.","citations":[],"coverage":{"searched":0,"matched":0,
        "readInFull":0,"label":"none"},"figures":[],"possiblyTruncated":false,"proposals":[{"what":"X","from":"A","to":"B",
        "ceremony":\#(ceremony)}]}
        """#.utf8))
    }

    @Test("a proposed setting that this app has no card for is named, and said to be confirmed on the Mac", arguments: [
        (#"{"purpose":"policy.set","target":"settings-tools","route":"/permissions/tools/prepare","payload":{},"replaces":"r"}"#, "Settings tools"),
        (#"{"purpose":"policy.set","target":"file-roots","route":"/file-roots/prepare","payload":{}}"#, "Folders"),
        (#"{"purpose":"policy.set","target":"a-new-one","route":"/x","payload":{}}"#, "A setting"),
    ])
    func settingOnMac(ceremony: String, title: String) throws {
        let answer = try proposing(ceremony)
        let proposal = try #require(answer.proposals?.first)
        #expect(AskPresentation.title(of: proposal) == title)
        #expect(AskPresentation.connector(of: proposal) == nil)
        #expect(SpokenText.make(from: answer)
            == "Review the proposed change below. Nothing has changed. To read all it changes and confirm it, ask for it in eido on your Mac.")
    }

    @Test("a connection's new rules are reviewed on its card here")
    func settingHere() throws {
        let answer = try proposing(
            #"{"purpose":"manifest.pin","target":"drive","route":"/connector-settings/drive/repin","payload":{}}"#)
        let proposal = try #require(answer.proposals?.first)
        #expect(AskPresentation.title(of: proposal) == "Google Drive")
        #expect(AskPresentation.connector(of: proposal) == "drive")
        #expect(SpokenText.make(from: answer) == "Review the proposed change below.")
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
            .init(tag: "M1", documentId: "d", source: "proton-mail", sourceRef: "r", title: title,
                  occurredAt: nil, injectionSuspected: false)
        }
        #expect(AskPresentation.label(for: citation("Invoice 42")) == "Invoice 42")
        #expect(AskPresentation.label(for: citation("")) == "Proton Mail")
        #expect(AskPresentation.label(for: citation(nil)) == "Proton Mail")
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

    private func decode(_ json: String) throws -> AskAnswer {
        try JSONDecoder().decode(AskAnswer.self, from: Data(json.utf8))
    }

    private static func body(
        status: String = "answered", tags: [String] = ["M1"], readers: String
    ) -> String {
        let citations = tags.map {
            #"{"tag":"\#($0)","documentId":"d","source":"mail","sourceRef":"r","injectionSuspected":false}"#
        }.joined(separator: ",")
        return #"""
        {"status":"\#(status)","answer":"Friday.","citations":[\#(citations)],"coverage":{"searched":1,"matched":1,"readInFull":1,"label":"label"},"figures":[],"possiblyTruncated":false\#(readers)}
        """#
    }

    @Test("an answer says who read the owner's items, in the web app's words", arguments: [
        ("", "Written on your Mac"),
        (#","alsoAsked":[{"party":"openai","items":3}]"#, "OpenAI was sent 3 items. Your Mac wrote this answer."),
        (#","readBy":{"party":"anthropic","items":1,"model":"example-1"}"#, "Anthropic read 1 item for this answer."),
        (
            #","readBy":{"party":"anthropic","items":3},"alsoAsked":[{"party":"lumo","items":2},{"party":"apple","items":4}]"#,
            "Anthropic read 3 items for this answer. Proton Lumo was sent 2 and Apple’s model 4 too."
        ),
        (#","readBy":{"party":"new-one","items":2}"#, "new-one read 2 items for this answer."),
    ])
    func readers(json: String, expected: String) throws {
        #expect(AskPresentation.readers(of: try decode(Self.body(readers: json))) == expected)
    }

    @Test("an answer that names no item says nothing, and one that was refused never says the Mac wrote it")
    func readersWithoutAnAnswer() throws {
        #expect(AskPresentation.readers(of: try decode(Self.body(tags: [], readers: ""))) == nil)
        let refused = Self.body(
            status: "refused", tags: [], readers: #","alsoAsked":[{"party":"openai","items":3}]"#)
        #expect(AskPresentation.readers(of: try decode(refused)) == "OpenAI was sent 3 items.")
    }

    private static func body(route: String?) -> String {
        let routeJSON = route.map { #","route":\#($0)"# } ?? ""
        return #"""
        {"status":"answered","answer":"Hello.","citations":[],"coverage":{"searched":0,"matched":0,"readInFull":0,"label":"nothing searched"},"figures":[],"possiblyTruncated":false\#(routeJSON)}
        """#
    }

    @Test("a chat route decodes and hides the search details")
    func chatRoute() throws {
        let result = try decode(Self.body(route: #""chat""#))
        #expect(result.route == .chat)
        #expect(!AskPresentation.showsSearchDetails(of: result))
    }

    @Test("every other route, and no route at all, shows the search details")
    func otherRoutes() throws {
        #expect(try decode(Self.body(route: #""search""#)).route == .search)
        #expect(try decode(Self.body(route: #""read""#)).route == .read)
        #expect(try decode(Self.body(route: #""propose""#)).route == .propose)
        for route in [#""search""#, #""read""#, #""propose""#, nil] {
            #expect(AskPresentation.showsSearchDetails(of: try decode(Self.body(route: route))))
        }
        #expect(try decode(Self.body(route: nil)).route == nil)
        #expect(try decode(Self.body(route: "null")).route == nil)
    }

    @Test("a route value this app does not know decodes as search")
    func unknownRoute() throws {
        let unknown = try decode(Self.body(route: #""summarise""#))
        #expect(unknown.route == .search)
        #expect(AskPresentation.showsSearchDetails(of: unknown))
        #expect(try decode(Self.body(route: "7")).route == .search)
    }

    @Test("a chat route survives the stream's final event")
    func chatFinalEvent() async throws {
        let feed = StreamFeed()
        let server = FakeServer(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), now: Date())
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in feed.reply })
        let core = CoreClient(api: APIClient(origin: server.origin, transport: transport))
        feed.send("event: delta\ndata: {\"text\":\"Hello\"}\n\n")
        feed.send("event: final\ndata: \(Self.body(route: #""chat""#))\n\n")
        feed.finish()
        let result = try await core.ask("hi") { _ in }
        #expect(result.route == .chat)
        #expect(result.answer == "Hello.")
        #expect(!AskPresentation.showsSearchDetails(of: result))
    }

    @Test("a stored chat turn decodes in a conversation, route and all")
    func chatTurn() throws {
        let json = #"""
        {"id":"c1","conversationId":"c1","digest":null,"turns":[
        {"id":"t1","role":"user","text":"hi","at":"2026-12-01T09:00:00Z","sources":[],"digested":false},
        {"id":"t2","role":"assistant","text":"Hello.","at":"2026-12-01T09:00:01Z","sources":[],"digested":false,"route":"chat"}]}
        """#
        let conversation = try JSONDecoder().decode(Conversation.self, from: Data(json.utf8))
        #expect(conversation.turns.map(\.text) == ["hi", "Hello."])
        #expect(conversation.turns.map(\.role) == [.user, .assistant])
    }

    @Test("VoiceOver hears the answer without its tags, and nothing for one the voice reads aloud")
    func announcesAnswer() {
        var entry = AskModel.Entry(question: "When is it due?", state: .streaming("Due"))
        #expect(AskPresentation.announcement(for: entry) == nil)
        entry.state = .answered(answer(text: "Due Friday [M1]."))
        #expect(AskPresentation.announcement(for: entry) == "Due Friday.")
        entry.isSpoken = true
        #expect(AskPresentation.announcement(for: entry) == nil)
    }

    @Test("VoiceOver hears what became of a request, not that nothing matched")
    func announcesRequest() {
        var entry = AskModel.Entry(question: "Call the marina tomorrow", state: .answered(answer(text: "", tags: [])))
        let intent = ProposalResult.Intent(
            intentId: "i", kind: "things.add_todo", title: "Call the marina", state: "pending", reason: nil)
        entry.request = AskModel.Request(step: .answered(ProposalResult(
            status: "proposed", intents: [intent], reason: nil, connectors: nil, choice: nil)))
        #expect(AskPresentation.announcement(for: entry) == "1 sent for your approval")
    }
}
