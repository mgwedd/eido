import Foundation
import Testing

@testable import Eido

@MainActor
struct SearchModelTests {
    private func search(_ handler: @escaping FakeTransport.Handler) throws -> (SearchModel, FakeTransport) {
        let transport = FakeTransport(handler)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let model = SearchModel(
            core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: { false })
        return (model, transport)
    }

    private nonisolated static let hitJSON = #"""
    {"hits":[{"conversationId":"c1","turnId":"t1","kind":"raw","snippet":"the \#u{E000}invoice\#u{E001}","score":1.5}]}
    """#

    @Test("a query under two characters does not search")
    func tooShort() throws {
        let (model, transport) = try search { _ in (200, Data(Self.hitJSON.utf8)) }
        model.query = "a"
        #expect(model.state == .idle)
        #expect(transport.requests.isEmpty)
    }

    @Test("results arrive after the pause, as the hits core returned")
    func results() async throws {
        let (model, transport) = try search { _ in (200, Data(Self.hitJSON.utf8)) }
        model.query = "invoice"
        #expect(model.state == .loading)
        #expect(await waitUntil { model.state != .loading })
        guard case .results(let hits) = model.state else {
            Issue.record("expected results, got \(model.state)")
            return
        }
        #expect(hits.map(\.conversationId) == ["c1"])
        #expect(hits.first?.snippet == "the \u{E000}invoice\u{E001}")
        #expect(transport.requests.count == 1)
    }

    @Test("typing again within the pause sends only the last query")
    func debounce() async throws {
        let (model, transport) = try search { _ in (200, Data(#"{"hits":[]}"#.utf8)) }
        model.query = "inv"
        model.query = "invo"
        model.query = "invoice"
        #expect(await waitUntil { model.state == .empty })
        #expect(transport.requests.count == 1)
        #expect(transport.requests.first?.url?.query?.contains("q=invoice") == true)
    }

    @Test("no hits is the empty state")
    func empty() async throws {
        let (model, _) = try search { _ in (200, Data(#"{"hits":[]}"#.utf8)) }
        model.query = "nothing"
        #expect(await waitUntil { model.state == .empty })
    }

    @Test("offline and server errors are different failures, and retry recovers")
    func failures() async throws {
        let mode = Counter()
        let (model, _) = try search { _ in
            switch mode.value {
            case 0: throw URLError(.notConnectedToInternet)
            case 1: return (500, Data())
            default: return (200, Data(#"{"hits":[]}"#.utf8))
            }
        }
        model.query = "invoice"
        #expect(await waitUntil { model.state == .failed(offline: true) })
        mode.increment()
        model.retry()
        #expect(await waitUntil { model.state == .failed(offline: false) })
        mode.increment()
        model.retry()
        #expect(await waitUntil { model.state == .empty })
    }

    @Test("a query is cut to 256 characters")
    func normalised() {
        #expect(SearchModel.normalised("  abc  ") == "abc")
        #expect(SearchModel.normalised(String(repeating: "x", count: 300)).count == 256)
    }
}
