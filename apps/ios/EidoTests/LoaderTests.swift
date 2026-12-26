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

struct LoadTroubleTests {
    private let early = Date(timeIntervalSince1970: 1_792_281_600)
    private func clock(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }

    @Test("reads that all worked have nothing to say")
    func none() {
        #expect(LoadTrouble([(problem: nil, readAt: early), (problem: nil, readAt: nil)]) == nil)
    }

    @Test("a Mac out of reach is said once for all reads, with the oldest time still shown and what to check")
    func offline() {
        let late = early.addingTimeInterval(3 * 3600)
        let trouble = LoadTrouble([
            (problem: .failed, readAt: late), (problem: .offline, readAt: early), (problem: .offline, readAt: nil),
        ])
        #expect(trouble?.text == "Can't reach your Mac. This is from \(clock(early)).")
        #expect(trouble?.help == "Check that your Mac is awake and Tailscale is connected.")
    }

    @Test("with nothing read before, no time is given")
    func neverRead() {
        #expect(LoadTrouble([(problem: .offline, readAt: nil)])?.text == "Can't reach your Mac.")
        #expect(LoadTrouble([(problem: .refused, readAt: nil)])?.text == "eido turned this down.")
    }

    @Test("when only another read of the card failed, the card is not said to be missing")
    func part() {
        let trouble = LoadTrouble([(problem: nil, readAt: Date()), (problem: .failed, readAt: early)])
        #expect(trouble?.text == "Some of this could not be loaded. That part is from \(clock(early)).")
        #expect(trouble?.help == nil)
    }
}
