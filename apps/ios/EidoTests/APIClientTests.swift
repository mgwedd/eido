import Foundation
import Testing

@testable import Eido

struct APIClientTests {
    private struct Echo: Decodable, Equatable { let ok: Bool }
    private struct Payload: Encodable { let value: String }

    private func client(_ handler: @escaping FakeTransport.Handler) throws -> (APIClient, FakeTransport) {
        let transport = FakeTransport(handler)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        return (APIClient(origin: origin, transport: transport), transport)
    }

    @Test("a POST sends JSON with the right headers to the origin")
    func post() async throws {
        let (api, transport) = try client { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let reply: Echo = try await api.post("/api/x", body: Payload(value: "v"))
        #expect(reply == Echo(ok: true))
        let request = try #require(transport.requests.first)
        #expect(request.url?.absoluteString == "https://eido.example.invalid:8443/api/x")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
        #expect(request.httpBody == Data(#"{"value":"v"}"#.utf8))
    }

    @Test("a GET carries no body and no authorization header")
    func get() async throws {
        let (api, transport) = try client { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        let _: Echo = try await api.get("/api/x")
        let request = try #require(transport.requests.first)
        #expect(request.httpMethod == "GET")
        #expect(request.httpBody == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test("a non-2xx answer carries its status and the body's error code")
    func httpError() async throws {
        let (api, _) = try client { _ in (403, Data(#"{"error":{"code":"verification_failed","message":"no"}}"#.utf8)) }
        await #expect(throws: APIError.http(status: 403, code: "verification_failed")) {
            let _: Echo = try await api.get("/api/x")
        }
    }

    @Test("a non-2xx answer without an error body has no code")
    func httpErrorWithoutBody() async throws {
        let (api, _) = try client { _ in (502, Data("<html>".utf8)) }
        await #expect(throws: APIError.http(status: 502, code: nil)) {
            let _: Echo = try await api.get("/api/x")
        }
    }

    @Test("a transport failure is unreachable")
    func unreachable() async throws {
        let (api, _) = try client { _ in throw URLError(.timedOut) }
        await #expect(throws: APIError.unreachable) {
            let _: Echo = try await api.get("/api/x")
        }
    }

    @Test("a 2xx answer that does not match the type is invalid")
    func invalid() async throws {
        let (api, _) = try client { _ in (200, Data(#"{"nope":1}"#.utf8)) }
        await #expect(throws: APIError.invalidResponse) {
            let _: Echo = try await api.get("/api/x")
        }
    }

    @Test("a cancelled request stays a cancellation, not an offline error")
    func cancelled() async throws {
        let (api, _) = try client { _ in throw URLError(.cancelled) }
        await #expect(throws: CancellationError.self) {
            let _: Echo = try await api.get("/api/x")
        }
    }
}

struct CoreClientTests {
    @Test("a query is percent-encoded so it cannot change the request", arguments: [
        ("a b&c", "a%20b%26c"), ("1+1=2", "1%2B1%3D2"), ("x/y", "x%2Fy"), ("café", "caf%C3%A9"), ("a-b_c.d~e", "a-b_c.d~e"),
    ])
    func encode(input: String, expected: String) {
        #expect(CoreClient.encode(input) == expected)
    }

    @Test("search puts the encoded query and the limit in the URL")
    func searchURL() async throws {
        let transport = FakeTransport { _ in (200, Data(#"{"hits":[]}"#.utf8)) }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let core = CoreClient(api: APIClient(origin: origin, transport: transport))
        let hits = try await core.search("tax & fees", limit: 20)
        #expect(hits.isEmpty)
        #expect(transport.requests.first?.url?.absoluteString
            == "https://eido.example.invalid/api/core/conversations/search?q=tax%20%26%20fees&limit=20")
    }

    @Test("ask posts the question to core with a long timeout")
    func ask() async throws {
        let server = FakeServer(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), now: Date())
        let core = CoreClient(api: APIClient(origin: server.origin, transport: server.transport))
        let answer = try await core.ask("When is the invoice due?") { _ in }
        #expect(answer.status == .answered)
        #expect(answer.citations.map(\.tag) == ["M1"])
        #expect(answer.coverage.matched == 4)
        #expect(server.askQuestions == ["When is the invoice due?"])
        #expect(server.transport.requests.first?.timeoutInterval == 180)
    }
}
