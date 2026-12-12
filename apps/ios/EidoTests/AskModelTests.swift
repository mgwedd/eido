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
