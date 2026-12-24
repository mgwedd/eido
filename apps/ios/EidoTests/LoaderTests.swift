import Foundation
import Testing

@testable import Eido

@MainActor
struct LoaderTests {
    /// Answers each read with the next result a test queued, once the test lets it go.
    @MainActor private final class Source {
        var results: [Result<Int, any Error>] = []
        var holds: [CheckedContinuation<Void, Never>] = []
        var isHeld = false

        func read() async throws -> Int {
            let result = results.removeFirst()
            if isHeld { await withCheckedContinuation { holds.append($0) } }
            return try result.get()
        }
    }

    private let source = Source()
    private let refused = Counter()

    private func loader(slowAfter: Duration = .seconds(60)) -> Loader<Int> {
        let source = source
        let refused = refused
        return Loader(slowAfter: slowAfter, onRefused: { refused.increment(); return true }, fetch: { try await source.read() })
    }

    @Test("a failed read keeps the last answer and says why")
    func keepsTheLastAnswer() async {
        source.results = [.success(1), .failure(APIError.unreachable), .success(2)]
        let loader = loader()
        await loader.refresh()
        await loader.refresh()
        #expect(loader.value == 1)
        #expect(loader.problem == .offline)
        await loader.refresh()
        #expect(loader.value == 2)
        #expect(loader.problem == nil)
    }

    @Test("a read turned away asks the app to check the session")
    func refusal() async {
        source.results = [.failure(APIError.http(status: 401, code: nil))]
        let loader = loader()
        await loader.refresh()
        #expect(loader.problem == .refused)
        #expect(refused.value == 1)
    }

    @Test("a slow answer is said to be slow until it arrives")
    func slow() async {
        source.results = [.success(1)]
        source.isHeld = true
        let loader = loader(slowAfter: .milliseconds(5))
        let reading = Task { await loader.refresh() }
        #expect(await waitUntil { loader.isSlow })
        source.holds.forEach { $0.resume() }
        await reading.value
        #expect(!loader.isSlow)
        #expect(loader.value == 1)
    }

    @Test("an answer that a newer read overtook is dropped")
    func overtaken() async {
        source.results = [.success(1), .success(2)]
        source.isHeld = true
        let loader = loader()
        let first = Task { await loader.refresh() }
        #expect(await waitUntil { source.holds.count == 1 })
        let second = Task { await loader.refresh() }
        #expect(await waitUntil { source.holds.count == 2 })
        source.holds[1].resume()
        await second.value
        source.holds[0].resume()
        await first.value
        #expect(loader.value == 2)
    }
}
