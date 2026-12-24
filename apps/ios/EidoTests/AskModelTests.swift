import Foundation
import Testing

@testable import Eido

@MainActor
struct AskModelTests {
    private func model(
        server: FakeServer, onRefused: @escaping @Sendable () async -> Bool = { false }
    ) -> AskModel {
        AskModel(core: CoreClient(api: APIClient(origin: server.origin, transport: server.transport)), onRefused: onRefused)
    }

    private func server() throws -> FakeServer {
        FakeServer(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), now: Date())
    }

    @Test("send needs a non-blank draft of at most 2000 characters")
    func canSend() throws {
        let ask = model(server: try server())
        #expect(!ask.canSend)
        ask.draft = "   \n "
        #expect(!ask.canSend)
        ask.draft = String(repeating: "a", count: 2000)
        #expect(ask.canSend)
        ask.draft = String(repeating: "a", count: 2001)
        #expect(!ask.canSend)
        #expect(ask.isOverLimit)
    }

    @Test("a sent question is trimmed, clears the draft and ends answered")
    func answers() async throws {
        let server = try server()
        let ask = model(server: server)
        ask.draft = "  When is the invoice due?  "
        ask.send()
        #expect(ask.draft.isEmpty)
        #expect(ask.entries.first?.question == "When is the invoice due?")
        #expect(await waitUntil { !ask.isPending })
        guard case .answered(let answer) = ask.entries.first?.state else {
            Issue.record("expected an answer, got \(String(describing: ask.entries.first?.state))")
            return
        }
        #expect(answer.answer == "The invoice is due Friday [M1].")
        #expect(server.askQuestions == ["When is the invoice due?"])
    }

    @Test("a second question waits for the first")
    func oneAtATime() async throws {
        let server = try server()
        let gate = AsyncGate()
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: FakeTransport { _ in
                gate.wait()
                return (200, Data(FakeServer.answeredBody.utf8))
            })), onRefused: { false })
        ask.draft = "first"
        ask.send()
        ask.draft = "second"
        #expect(!ask.canSend)
        ask.send()
        #expect(ask.entries.count == 1)
        gate.open()
        #expect(await waitUntil { !ask.isPending })
    }

    @Test("offline shows the offline failure, and retry answers once the Mac is back")
    func offlineThenRetry() async throws {
        let server = try server()
        server.configure(reachable: false)
        let ask = model(server: server)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.offline) })
        server.configure(reachable: true)
        let id = try #require(ask.entries.first?.id)
        ask.retry(id)
        #expect(await waitUntil { !ask.isPending })
        guard case .answered = ask.entries.first?.state else {
            Issue.record("expected an answer after retry")
            return
        }
    }

    @Test("a core error is the model-unavailable failure")
    func modelUnavailable() async throws {
        let server = try server()
        server.configure(askStatus: 503, askBody: #"{"error":{"code":"model_unavailable","message":"x"}}"#)
        let ask = model(server: server)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.modelUnavailable) })
    }

    @Test("a 401 asks the app to recheck the session and shows a refusal")
    func refused() async throws {
        let server = try server()
        server.configure(askStatus: 401, askBody: #"{"error":{"code":"unauthorized","message":"x"}}"#)
        let rechecked = Counter()
        let ask = model(server: server, onRefused: { rechecked.increment(); return false })
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.refused) })
        #expect(rechecked.value == 1)
    }

    /// The `askId` each request to `path` named.
    private func askIds(_ transport: FakeTransport, _ path: String) -> [String] {
        transport.requests.filter { $0.url?.path == path }.compactMap { request in
            let body = request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            return body?["askId"] as? String
        }
    }

    @Test("cancel stops the question on the Mac too, takes it out of the thread and ignores the late answer")
    func cancel() async throws {
        let gate = AsyncGate()
        let server = try server()
        let transport = FakeTransport { request in
            if request.url?.path == "/api/core/ask/stop" { return (204, Data()) }
            gate.wait()
            return (200, Data(FakeServer.answeredBody.utf8))
        }
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: transport)), onRefused: { false })
        ask.draft = "q"
        ask.send()
        #expect(ask.isPending)
        ask.cancel()
        #expect(ask.entries.isEmpty)
        gate.open()
        try await Task.sleep(for: .milliseconds(100))
        #expect(ask.entries.isEmpty)
    }

    @Test("a stop names the question it stops, once, and each question has a name of its own")
    func stopNames() async throws {
        let feed = StreamFeed()
        let (ask, transport) = try streaming(feed)
        ask.draft = "first"
        ask.send()
        #expect(await waitUntil { askIds(transport, "/api/core/ask").count == 1 })
        ask.cancel()
        // With nothing on its way there is nothing to stop.
        ask.cancel()
        #expect(await waitUntil { !askIds(transport, "/api/core/ask/stop").isEmpty })
        ask.draft = "second"
        ask.send()
        #expect(await waitUntil { askIds(transport, "/api/core/ask").count == 2 })
        try await Task.sleep(for: .milliseconds(50))
        let asked = askIds(transport, "/api/core/ask")
        #expect(askIds(transport, "/api/core/ask/stop") == [asked[0]])
        #expect(asked[0] != asked[1])
        #expect(asked.allSatisfy { $0 == $0.lowercased() && UUID(uuidString: $0) != nil })
    }

    @Test("what a search found shows before the words, and goes when the answer is there")
    func found() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send("event: found\ndata: {\"items\":[{\"documentId\":\"d-1\",\"source\":\"gmail\",\"title\":\"Slip 22\"},{\"documentId\":\"d-2\",\"source\":\"drive\"}]}\n\n")
        #expect(await waitUntil { ask.entries.first?.found.count == 2 })
        #expect(ask.entries.first?.found.map(\.title) == ["Slip 22", nil])
        // One that can't be read shows nothing new and breaks nothing.
        feed.send("event: found\ndata: {\"items\":7}\n\n")
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        #expect(ask.entries.first?.found.count == 2)
        feed.send(Self.final)
        #expect(await waitUntil { !ask.isPending })
        #expect(ask.entries.first?.found.isEmpty == true)
    }

    private func streaming(_ feed: StreamFeed) throws -> (AskModel, FakeTransport) {
        let server = try server()
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in feed.reply })
        let ask = AskModel(core: CoreClient(api: APIClient(origin: server.origin, transport: transport)), onRefused: { false })
        return (ask, transport)
    }

    private static func delta(_ text: String) -> String {
        "event: delta\ndata: {\"text\":\"\(text)\"}\n\n"
    }

    private static let final = "event: final\ndata: \(FakeServer.answeredBody.replacingOccurrences(of: "\n", with: ""))\n\n"

    @Test("streamed text shows as it arrives, then the checked answer replaces it")
    func streamsThenAnswers() async throws {
        let feed = StreamFeed()
        let (ask, transport) = try streaming(feed)
        ask.draft = "When is the invoice due?"
        ask.send()
        #expect(ask.entries.first?.state == .pending)
        feed.send(Self.delta("The invoice is "))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice is ") })
        #expect(ask.isPending)
        #expect(!ask.canSend)
        feed.send(Self.delta("due Thursday"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice is due Thursday") })
        feed.send(Self.final)
        #expect(await waitUntil { !ask.isPending })
        guard case .answered(let answer) = ask.entries.first?.state else {
            Issue.record("expected an answer, got \(String(describing: ask.entries.first?.state))")
            return
        }
        // The checked answer corrected the provisional text; nothing of the streamed text is kept.
        #expect(answer.answer == "The invoice is due Friday [M1].")
        #expect(answer.citations.map(\.tag) == ["M1"])
        #expect(transport.requests.first?.value(forHTTPHeaderField: "Accept")?.contains("text/event-stream") == true)
    }

    @Test("a stream that breaks partway shows the offline failure and drops the partial text")
    func breaksPartway() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        feed.fail(URLError(.networkConnectionLost))
        #expect(await waitUntil { ask.entries.first?.state == .failed(.offline) })
        #expect(!ask.isPending)
    }

    @Test("an error event after some text is the model-unavailable failure")
    func errorEvent() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        feed.send("event: error\ndata: {\"error\":{\"code\":\"busy\",\"message\":\"x\"}}\n\n")
        #expect(await waitUntil { ask.entries.first?.state == .failed(.modelUnavailable) })
    }

    @Test("a stream that ends without a final answer is the model-unavailable failure")
    func endsWithoutFinal() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        feed.finish()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.modelUnavailable) })
    }

    @Test("cancel mid-stream takes the question out and ignores what core sends after")
    func cancelMidStream() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        ask.cancel()
        #expect(ask.entries.isEmpty)
        feed.send(Self.delta(" is due"))
        feed.send(Self.final)
        try await Task.sleep(for: .milliseconds(100))
        #expect(ask.entries.isEmpty)
    }

    @Test("a spoken question returns the checked answer, not the streamed text")
    func spokenWaitsForFinal() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        let outcome = Task { await ask.sendSpoken("When is the invoice due?") }
        #expect(await waitUntil { ask.isPending })
        feed.send(Self.delta("The invoice is due Thursday"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice is due Thursday") })
        feed.send(Self.final)
        guard case .answered(let answer)? = await outcome.value else {
            Issue.record("expected the checked answer")
            return
        }
        #expect(answer.answer == "The invoice is due Friday [M1].")
    }

    @Test("a 401 before the stream starts refuses and asks the app to recheck the session")
    func refusedBeforeStream() async throws {
        let feed = StreamFeed(status: 401, contentType: "application/json")
        feed.send(#"{"error":{"code":"unauthorized","message":"x"}}"#)
        feed.finish()
        let server = try server()
        let rechecked = Counter()
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in feed.reply })
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: transport)),
            onRefused: { rechecked.increment(); return false })
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.refused) })
        #expect(rechecked.value == 1)
    }
}

/// Blocks a fake transport's handler until the test opens it.
final class AsyncGate: @unchecked Sendable {
    private let semaphore = DispatchSemaphore(value: 0)
    func wait() { _ = semaphore.wait(timeout: .now() + 10) }
    func open() { semaphore.signal() }
}

final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func increment() { lock.withLock { count += 1 } }
    var value: Int { lock.withLock { count } }
}
