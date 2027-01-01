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

    @Test("offline nothing was sent, and trying again answers once the Mac is back")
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
        // Core knows it by its name, so nothing it asks for is done twice.
        let asked = askIds(server.transport, "/api/core/ask")
        #expect(asked.count == 2)
        #expect(Set(asked).count == 1)
    }

    @Test("a question core turned away changed nothing, and can be sent again")
    func turnedAway() async throws {
        let server = try server()
        server.configure(askStatus: 404, askBody: #"{"error":{"code":"not_found","message":"x"}}"#)
        let ask = model(server: server)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.modelUnavailable) })
        ask.retry(try #require(ask.entries.first?.id))
        #expect(await waitUntil { server.askQuestions.count == 2 && !ask.isPending })
    }

    @Test("a server error may have come after a change, so it says so, reads what waits and offers no other try", arguments: [
        (503, "busy"), (503, "gate_unavailable"), (502, "unconfirmed"), (409, "unconfirmed"), (500, "internal"),
    ])
    func unclear(status: Int, code: String) async throws {
        let server = try server()
        server.configure(askStatus: status, askBody: #"{"error":{"code":"\#(code)","message":"x"}}"#)
        let ask = model(server: server)
        let read = Counter()
        ask.onProposed = { read.increment() }
        ask.draft = "Remind me to call the marina"
        ask.send()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.unclear) })
        #expect(AskPresentation.message(for: .unclear)
            == "This may have gone through. Look at What eido did before you ask again.")
        #expect(read.value == 1)
        ask.retry(try #require(ask.entries.first?.id))
        #expect(!ask.isPending)
        #expect(server.askQuestions.count == 1)
    }

    @Test("only a request that never left is offline: a lost answer or a timeout may have changed something", arguments: [
        (URLError.Code.notConnectedToInternet, AskModel.Failure.offline), (.cannotFindHost, .offline),
        (.cannotConnectToHost, .offline), (.networkConnectionLost, .unclear), (.timedOut, .unclear),
    ])
    func neverSent(code: URLError.Code, failure: AskModel.Failure) async throws {
        let transport = FakeTransport { _ in throw URLError(code) }
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: try server().origin, transport: transport)), onRefused: { false })
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        #expect(ask.entries.first?.state == .failed(failure))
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

    @Test("cancel stops the question on the Mac too, keeps it in the thread and reads what waits")
    func cancel() async throws {
        let gate = AsyncGate()
        let server = try server()
        let transport = FakeTransport { request in
            if request.url?.path == "/api/core/ask/stop" { return (204, Data()) }
            gate.wait()
            return (502, Data(#"{"error":{"code":"unconfirmed","message":"x"}}"#.utf8))
        }
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: transport)), onRefused: { false })
        let read = Counter()
        ask.onProposed = { read.increment() }
        ask.draft = "q"
        ask.send()
        #expect(ask.isPending)
        ask.cancel()
        #expect(ask.entries.map(\.question) == ["q"])
        #expect(ask.entries.first?.state == .stopped)
        #expect(AskPresentation.stopped == "Stopped. If this asked for a change, it may have gone through.")
        gate.open()
        #expect(await waitUntil { read.value == 1 })
        try await Task.sleep(for: .milliseconds(100))
        // An answer that says nothing of what came of it changes nothing.
        #expect(ask.entries.first?.state == .stopped)
        #expect(read.value == 1)
        // The next question can be asked, and the stopped one is not sent again.
        ask.retry(try #require(ask.entries.first?.id))
        #expect(!ask.isPending)
    }

    @Test("a stop names the question it stops, once, and each question has a name of its own")
    func stopNames() async throws {
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in StreamFeed().reply })
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: try server().origin, transport: transport)), onRefused: { false })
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

    private func streaming(
        _ feed: StreamFeed, lateAnswer: Duration = .seconds(3)
    ) throws -> (AskModel, FakeTransport) {
        let server = try server()
        let transport = FakeTransport({ _ in (404, Data()) }, stream: { _ in feed.reply })
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: transport)), lateAnswer: lateAnswer,
            onRefused: { false })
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

    @Test("a stream that breaks partway may have changed something, and its partial text goes")
    func breaksPartway() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        feed.fail(URLError(.networkConnectionLost))
        #expect(await waitUntil { ask.entries.first?.state == .failed(.unclear) })
        #expect(!ask.isPending)
    }

    @Test("an error event may come after a change, whatever its code", arguments: ["busy", "gate_unavailable", "unconfirmed"])
    func errorEvent(code: String) async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        feed.send("event: error\ndata: {\"error\":{\"code\":\"\(code)\",\"message\":\"x\"}}\n\n")
        #expect(await waitUntil { ask.entries.first?.state == .failed(.unclear) })
    }

    @Test("a stream that ends without a final answer may have changed something")
    func endsWithoutFinal() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        feed.finish()
        #expect(await waitUntil { ask.entries.first?.state == .failed(.unclear) })
    }

    @Test("cancel mid-stream drops the text and the words after it, and shows an answer that still comes")
    func cancelMidStream() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        ask.draft = "q"
        ask.send()
        feed.send(Self.delta("The invoice"))
        #expect(await waitUntil { ask.entries.first?.state == .streaming("The invoice") })
        ask.cancel()
        #expect(ask.entries.map(\.state) == [.stopped])
        feed.send(Self.delta(" is due"))
        try await Task.sleep(for: .milliseconds(100))
        #expect(ask.entries.map(\.state) == [.stopped])
        #expect(!ask.isPending)
        feed.send(Self.final)
        #expect(await waitUntil { ask.entries.first?.state != .stopped })
        guard case .answered = ask.entries.first?.state else {
            Issue.record("expected the answer that came after the stop")
            return
        }
    }

    @Test("a change that got through before the stop is shown, and what waits is read again")
    func stoppedChange() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed)
        let read = Counter()
        ask.onProposed = { read.increment() }
        ask.draft = "Remind me to call the marina"
        ask.send()
        ask.cancel()
        #expect(await waitUntil { read.value == 1 })
        feed.send("""
        event: final
        data: {"status":"answered","answer":"Proposed 1 change.","citations":[],"coverage":{"searched":0,"matched":0,"readInFull":0,"label":"nothing searched"},"figures":[],"possiblyTruncated":false,"proposalResult":{"status":"proposed","intents":[{"intentId":"i-1","kind":"things.add_todo","title":"Call the marina","tier":"approval","state":"pending"}]}}


        """)
        #expect(await waitUntil { ask.entries.first?.request != nil })
        guard case .answered(let result)? = ask.entries.first?.request?.step else {
            Issue.record("expected what came of the request")
            return
        }
        #expect(result.intents.map(\.intentId) == ["i-1"])
        #expect(read.value == 2)
    }

    @Test("a stopped question is heard for a moment and no longer, and holds nobody up")
    func stoppedForGood() async throws {
        let feed = StreamFeed()
        let (ask, _) = try streaming(feed, lateAnswer: .milliseconds(20))
        let outcome = Task { await ask.sendSpoken("q") }
        #expect(await waitUntil { ask.isPending })
        ask.cancel()
        #expect(await outcome.value == .stopped)
        try await Task.sleep(for: .milliseconds(100))
        feed.send(Self.final)
        try await Task.sleep(for: .milliseconds(100))
        #expect(ask.entries.map(\.state) == [.stopped])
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
        #expect(askBodies(server.transport).map { $0["spoken"] == nil } == [true])
    }

    @Test("a spoken question that failed is still a spoken one when it is asked again")
    func retriedStaysSpoken() async throws {
        let server = try server()
        // Turned away, so it changed nothing and can be asked again.
        server.configure(askStatus: 404, askBody: #"{"error":{"code":"not_found","message":"x"}}"#)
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
