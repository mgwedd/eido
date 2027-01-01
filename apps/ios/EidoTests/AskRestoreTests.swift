import Foundation
import Testing

@testable import Eido

@MainActor
struct AskRestoreTests {
    private func ask(
        refused: @escaping @Sendable () async -> Bool = { false },
        _ handler: @escaping FakeTransport.Handler
    ) throws -> (AskModel, FakeTransport) {
        let transport = FakeTransport(handler)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let model = AskModel(
            core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: refused)
        return (model, transport)
    }

    private nonisolated static func turn(_ id: String, _ role: String, _ text: String) -> String {
        #"{"id":"\#(id)","role":"\#(role)","text":"\#(text)","at":"2026-12-10T09:00:00.000Z","sources":[],"digested":false}"#
    }

    private nonisolated static func thread(_ turns: [String]) -> Data {
        Data(#"{"id":"c2","conversationId":"c2","turns":[\#(turns.joined(separator: ","))],"digest":null}"#.utf8)
    }

    private nonisolated static let list = Data(
        #"{"conversations":[{"id":"c2","createdAt":"a","lastActivityAt":"b","collectionId":null,"title":null}],"nextOffset":null}"#.utf8)

    private nonisolated static let emptyList = Data(#"{"conversations":[],"nextOffset":null}"#.utf8)

    /// Serves the list, then the thread, and answers asks with the standard fake answer.
    private nonisolated static func core(
        _ turns: [String]
    ) -> FakeTransport.Handler {
        { request in
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/core/conversations"): return (200, list)
            case ("GET", "/api/core/conversations/c2"): return (200, thread(turns))
            case ("POST", "/api/core/ask"): return (200, Data(FakeServer.answeredBody.utf8))
            default: return (404, Data())
            }
        }
    }

    /// What the last question sent, without the random name each question gets.
    private func askedBody(_ transport: FakeTransport, typed: Bool? = nil) throws -> [String: String] {
        let post = try #require(transport.requests.last { $0.httpMethod == "POST" })
        var sent = try #require(post.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        #expect(sent.removeValue(forKey: "outside") as? [String] == [], "nothing was agreed to, and that is said")
        #expect(sent.removeValue(forKey: "typed") as? Bool == typed, "only words typed here say so")
        var body = try #require(sent as? [String: String])
        let askId = body.removeValue(forKey: "askId")
        let name = try #require(askId)
        #expect(UUID(uuidString: name) != nil && name == name.lowercased())
        return body
    }

    @Test("the most recent thread comes back as question and answer pairs")
    func restoresTheThread() async throws {
        let (ask, transport) = try ask(Self.core([
            Self.turn("t1", "user", "When is the invoice due?"),
            Self.turn("t2", "assistant", "Friday."),
            Self.turn("t3", "user", "And the rent?"),
            Self.turn("t4", "assistant", "The first."),
        ]))
        await ask.restore()
        #expect(ask.entries.map(\.question) == ["When is the invoice due?", "And the rent?"])
        #expect(ask.entries.map(\.state) == [.restored("Friday."), .restored("The first.")])
        #expect(!ask.isPending)
        let list = try #require(transport.requests.first?.url)
        #expect(list.path == "/api/core/conversations")
        #expect(list.query == "limit=1")
    }

    @Test("a restored answer still says who read the items for it")
    func restoresTheReaders() async throws {
        func answer(_ id: String, _ rest: String) -> String {
            #"{"id":"\#(id)","role":"assistant","text":"a","at":"2026-12-10T09:00:00.000Z","digested":false,\#(rest)}"#
        }
        let (ask, _) = try ask(Self.core([
            Self.turn("t1", "user", "one"),
            answer("t2", #""sources":["M1"]"#),
            Self.turn("t3", "user", "two"),
            answer("t4", #""sources":["M1"],"alsoAsked":[{"party":"openai","items":3}]"#),
            Self.turn("t5", "user", "three"),
            answer("t6", #""sources":[],"readBy":{"party":"lumo","items":1,"model":"example-1"}"#),
        ]))
        await ask.restore()
        #expect(ask.entries.map(\.state) == [
            .restored("a", readers: "Written on your Mac"),
            .restored("a", readers: "OpenAI was sent 3 items. Your Mac wrote this answer."),
            .restored("a", readers: "Proton Lumo read 1 item for this answer."),
        ])
    }

    @Test("a question after a restore continues the restored thread")
    func continuesTheThread() async throws {
        let (ask, transport) = try ask(Self.core([
            Self.turn("t1", "user", "q"), Self.turn("t2", "assistant", "a"),
        ]))
        await ask.restore()
        ask.draft = "next"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        let body = try askedBody(transport)
        #expect(body == ["question": "next", "conversationId": "c2"])
    }

    @Test("with no thread to restore the thread stays empty and asks use the default thread")
    func emptyList() async throws {
        let (ask, transport) = try ask { request in
            if request.httpMethod == "POST" { return (200, Data(FakeServer.answeredBody.utf8)) }
            return (200, Self.emptyList)
        }
        await ask.restore()
        #expect(ask.entries.isEmpty)
        ask.draft = "first"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        let body = try askedBody(transport)
        #expect(body == ["question": "first"])
    }

    @Test("an unreachable core leaves the thread empty")
    func unreachable() async throws {
        let (ask, _) = try ask { _ in throw URLError(.notConnectedToInternet) }
        await ask.restore()
        #expect(ask.entries.isEmpty)
    }

    @Test("a thread that cannot be read leaves the thread empty and asks use the default thread")
    func threadFails() async throws {
        let (ask, transport) = try ask { request in
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/core/conversations"): return (200, Self.list)
            case ("POST", "/api/core/ask"): return (200, Data(FakeServer.answeredBody.utf8))
            default: return (500, Data())
            }
        }
        await ask.restore()
        #expect(ask.entries.isEmpty)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        let body = try askedBody(transport, typed: true)
        #expect(body == ["question": "q"])
    }

    @Test("a refused read checks the gate session and leaves the thread empty")
    func refused() async throws {
        let calls = Counter()
        let (ask, _) = try ask(refused: { calls.increment(); return true }) { _ in (401, Data()) }
        await ask.restore()
        #expect(ask.entries.isEmpty)
        #expect(calls.value == 1)
    }

    @Test("restore reads core once per session")
    func onlyOnce() async throws {
        let (ask, transport) = try ask(Self.core([
            Self.turn("t1", "user", "q"), Self.turn("t2", "assistant", "a"),
        ]))
        await ask.restore()
        await ask.restore()
        #expect(transport.requests.count == 2)
        #expect(ask.entries.count == 1)
    }

    @Test("a question typed while the thread loads is not overwritten by the restored thread")
    func typedFirstWins() async throws {
        let gate = AsyncGate()
        let (ask, _) = try ask { request in
            switch (request.httpMethod ?? "", request.url?.path ?? "") {
            case ("GET", "/api/core/conversations"):
                gate.wait()
                return (200, Self.list)
            case ("GET", "/api/core/conversations/c2"):
                return (200, Self.thread([Self.turn("t1", "user", "old"), Self.turn("t2", "assistant", "old answer")]))
            default: return (200, Data(FakeServer.answeredBody.utf8))
            }
        }
        let loading = Task { await ask.restore() }
        ask.draft = "typed"
        ask.send()
        gate.open()
        await loading.value
        #expect(await waitUntil { !ask.isPending })
        #expect(ask.entries.map(\.question) == ["typed"])
    }

    @Test("an unanswered question, an answer with no question and digests are left out")
    func pairing() {
        func turn(_ role: Conversation.Turn.Role, _ text: String) -> Conversation.Turn {
            Conversation.Turn(id: text, role: role, text: text, at: "x")
        }
        let entries = AskModel.entries(from: [
            turn(.summary, "digest"),
            turn(.assistant, "orphan answer"),
            turn(.user, "dropped question"),
            turn(.user, "kept question"),
            turn(.assistant, "kept answer"),
            turn(.user, "unanswered"),
        ])
        #expect(entries.map(\.question) == ["kept question"])
        #expect(entries.map(\.state) == [.restored("kept answer")])
    }
}
