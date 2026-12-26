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

    @Test("cancel takes the pending question out of the thread and ignores the late answer")
    func cancel() async throws {
        let gate = AsyncGate()
        let server = try server()
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: FakeTransport { _ in
                gate.wait()
                return (200, Data(FakeServer.answeredBody.utf8))
            })), onRefused: { false })
        ask.draft = "q"
        ask.send()
        #expect(ask.isPending)
        ask.cancel()
        #expect(ask.entries.isEmpty)
        gate.open()
        try await Task.sleep(for: .milliseconds(100))
        #expect(ask.entries.isEmpty)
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

    @Test("a typed question does not say that it was spoken")
    func typedIsNotSpoken() async throws {
        let server = try server()
        let ask = model(server: server)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        #expect(askBodies(server.transport).map { $0.keys.sorted() } == [["question"]])
    }

    @Test("a spoken question that failed is still a spoken one when it is asked again")
    func retriedStaysSpoken() async throws {
        let server = try server()
        server.configure(askStatus: 503, askBody: "{}")
        let ask = model(server: server)
        #expect(await ask.sendSpoken("q") == .failed(.modelUnavailable))
        ask.retry(try #require(ask.entries.first?.id))
        #expect(await waitUntil { !ask.isPending })
        #expect(askBodies(server.transport).map { $0["spoken"] as? Bool } == [true, true])
    }

    @Test("a session that ends mid-stream refuses and asks the app to recheck it")
    func refusedMidStream() async throws {
        let feed = StreamFeed()
        let server = try server()
        let rechecked = Counter()
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in feed.reply })
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: transport)),
            onRefused: { rechecked.increment(); return false })
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        feed.send("event: error\ndata: {\"error\":{\"code\":\"unauthenticated\",\"message\":\"x\"}}\n\n")
        #expect(await waitUntil { ask.entries.first?.state == .failed(.refused) })
        #expect(rechecked.value == 1)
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

/// The body of each question sent to core, in order.
func askBodies(_ transport: FakeTransport) -> [[String: Any]] {
    transport.requests
        .filter { $0.url?.path == "/api/core/ask" }
        .compactMap { request in
            request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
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
