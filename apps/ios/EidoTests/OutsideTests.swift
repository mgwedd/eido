import Foundation
import Testing

@testable import Eido

/// The owner's yes before a question can reach an AI outside eido, and what goes with each question.
@MainActor
struct OutsideTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        gate.answers("POST /api/core/ask", FakeServer.answeredBody)
    }

    private static func reader(_ party: String, _ name: String, asked: Bool = true, reads: String = "") -> String {
        #"{"party":"\#(party)","name":"\#(name)","asked":\#(asked),"reads":[\#(reads)]}"#
    }

    private func serve(_ readers: String...) {
        gate.answers("GET /api/gate/access/outside", #"{"readers":[\#(readers.joined(separator: ","))]}"#)
    }

    private func session(
        said: [String: Bool] = [:], keep: @escaping @MainActor ([String: Bool]) -> Void = { _ in }
    ) throws -> Session {
        Session(
            origin: try #require(ServerOrigin(parsing: SettingsTestGate.origin)), transport: gate.transport, signer: signer,
            isDemo: false, recognizer: FakeRecognizer(), synthesizer: FakeSynthesizer(), outsideSaid: said,
            keepOutside: keep, refused: { true })
    }

    /// Who each question may go to, in the order they were asked.
    private var sent: [[String]] {
        gate.transport.requests.filter { $0.url?.path == "/api/core/ask" }.map { request in
            let body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            return body?["outside"]?.items?.compactMap(\.string) ?? ["left out"]
        }
    }

    private func ask(_ question: String, in session: Session) async throws {
        session.ask.draft = question
        session.chat.send()
        try await answered(session)
    }

    private func answered(_ session: Session) async throws {
        for _ in 0..<400 where session.ask.isPending { try await Task.sleep(for: .milliseconds(5)) }
        #expect(!session.ask.isPending)
    }

    @Test("with no outside AI a question goes at once, and says that it stays on the Mac")
    func none() async throws {
        let t = try Self()
        t.serve(Self.reader("claude", "Claude", asked: false, reads: #"{"area":"email","see":45}"#))
        let session = try t.session()
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        #expect(session.outside.asking == nil)
        #expect(t.sent == [[]])
    }

    @Test("a question that could reach a new AI waits for the owner's word, and goes with it")
    func waitsForTheWord() async throws {
        let t = try Self()
        t.serve(Self.reader("anthropic", "Anthropic"))
        let store = MemorySettings()
        let session = try t.session(keep: { store.outside = $0 })
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        #expect(session.outside.asking?.name == "Anthropic")
        #expect(t.sent.isEmpty)
        #expect(session.ask.draft == "When is the rent due?", "it stays in the box")

        session.outside.say(true, about: "anthropic")
        try await t.answered(session)
        #expect(session.outside.asking == nil)
        #expect(session.ask.draft.isEmpty)
        #expect(t.sent == [["anthropic"]])
        #expect(store.outside == ["anthropic": true])

        try await t.ask("And the water?", in: session)
        #expect(t.sent.count == 2, "it is asked once")
    }

    @Test("a no keeps the question on the Mac, and can be taken back later")
    func no() async throws {
        let t = try Self()
        t.serve(Self.reader("anthropic", "Anthropic"))
        let session = try t.session()
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        session.outside.say(false, about: "anthropic")
        try await t.answered(session)
        #expect(t.sent == [[]])

        session.outside.say(true, about: "anthropic")
        #expect(t.sent.count == 1, "a change on the card sends nothing")
        try await t.ask("And the water?", in: session)
        #expect(t.sent.last == ["anthropic"])
    }

    @Test("closing the screen sends nothing, and the next question asks again")
    func closed() async throws {
        let t = try Self()
        t.serve(Self.reader("anthropic", "Anthropic"))
        let session = try t.session()
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        session.outside.letGo()
        #expect(session.outside.asking == nil)
        session.outside.say(true, about: "openai")
        #expect(t.sent.isEmpty)
        session.chat.send()
        #expect(session.outside.asking?.party == "anthropic")
    }

    @Test("each new AI is asked about, one at a time, and those already answered are not")
    func eachOnce() async throws {
        let t = try Self()
        t.serve(
            Self.reader("anthropic", "Anthropic"), Self.reader("openai", "OpenAI"), Self.reader("gemini", "Google Gemini"))
        let session = try t.session(said: ["anthropic": true])
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        #expect(session.outside.asking?.party == "openai")
        session.outside.say(false, about: "openai")
        #expect(session.outside.asking?.party == "gemini")
        #expect(t.sent.isEmpty)
        session.outside.say(true, about: "gemini")
        try await t.answered(session)
        #expect(t.sent == [["anthropic", "gemini"]])
    }

    @Test("when the Mac can't say who there is, a question goes only to those agreed to before")
    func unknown() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access/outside", 503, SettingsTestGate.refusal)
        let session = try t.session(said: ["anthropic": true, "openai": false])
        await session.outside.loader.refresh()
        try await t.ask("When is the rent due?", in: session)
        #expect(t.sent == [["anthropic"]])
    }

    @Test("a spoken question is never held up, and reaches no AI that was not agreed to")
    func spoken() async throws {
        let t = try Self()
        t.serve(Self.reader("anthropic", "Anthropic"))
        let session = try t.session()
        await session.outside.loader.refresh()
        _ = await session.ask.sendSpoken("When is the rent due?")
        #expect(session.outside.asking == nil)
        #expect(t.sent == [[]])
    }

    @Test("Apple's model is left out where core can't reach it, and only then", arguments: [
        (#"{"apple":false}"#, 200, ["anthropic"]),
        (#"{"apple":true}"#, 200, ["apple", "anthropic"]),
        ("", 503, ["apple", "anthropic"]),
    ])
    func apple(ready: String, status: Int, parties: [String]) async throws {
        let t = try Self()
        t.serve(Self.reader("apple", "Apple’s model"), Self.reader("anthropic", "Anthropic"))
        t.gate.answers("GET /api/core/ask/readers", status, ready)
        let session = try t.session()
        await session.outside.loader.refresh()
        #expect(session.outside.loader.value?.readers.map(\.party) == parties)
    }

    @Test("what one gets is told by area, with the question first")
    func gifts() throws {
        let reads = [("email", 45), ("calendar", 100), ("money", 20), ("docs", 29), ("todos", 10), ("recipes", 96)]
        let shares = reads.map { OutsideReader.Share(area: $0.0, see: $0.1) }
        let gifts = OutsideGift.all(of: OutsideReader(party: "openai", name: "OpenAI", asked: true, reads: shares))
        #expect(gifts.map(\.title) == [
            "The question you type", "Email", "Calendar", "Money", "Documents", "To-dos", "Recipes",
        ])
        #expect(gifts.map(\.level) == [5, 4, 5, 2, 3, 1, 5])
        #expect(OutsideGift.words(Array(gifts.prefix(2))) == "The question you type: every word. Email: a summary.")
        let visitor = OutsideReader(party: "claude", name: "Claude", asked: false, reads: [])
        #expect(OutsideGift.all(of: visitor).isEmpty)
    }

    @Test("what the owner said is kept for the next launch")
    func kept() throws {
        let defaults = try #require(UserDefaults(suiteName: "outside-tests"))
        defer { defaults.removePersistentDomain(forName: "outside-tests") }
        UserDefaultsSettings(defaults: defaults).outside = ["anthropic": true, "openai": false]
        #expect(UserDefaultsSettings(defaults: defaults).outside == ["anthropic": true, "openai": false])
    }

    @Test("the demo asks too, and sends nothing whatever is said")
    func demo() async throws {
        let session = try settingsTestSession(DemoServer(), signer: signer, isDemo: true)
        await session.outside.loader.refresh()
        session.ask.draft = "When is the workshop?"
        session.chat.send()
        #expect(session.outside.asking?.name == "Anthropic")
        session.outside.say(true, about: "anthropic")
        try await answered(session)
        guard case .answered? = session.ask.entries.last?.state else {
            Issue.record("the demo did not answer")
            return
        }
    }

    @Test("the demo opens eido's own pages and the iPhone's settings, and no other address", arguments: [
        (EidoPages.privacy, true), (EidoPages.support, true), ("app-settings:", true),
        ("https://accounts.google.com/", false), ("https://github.com/mgwedd/mac-mcp-relay", false),
        ("http://example.invalid/", false),
    ])
    func demoAddresses(address: String, opens: Bool) throws {
        #expect(EidoPages.opensInDemo(try #require(URL(string: address))) == opens)
    }
}
