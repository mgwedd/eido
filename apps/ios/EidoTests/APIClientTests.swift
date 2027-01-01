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

/// Answers every request with a 307 to `target`, as a server that wants the request sent elsewhere
/// does, and keeps the addresses that were asked for.
private final class RedirectingServer: URLProtocol, @unchecked Sendable {
    static let target = "https://eido.example.invalid/api/gate/intents/i-1/tap"

    private static let lock = NSLock()
    nonisolated(unsafe) private static var asked: [String] = []
    static var addresses: [String] { lock.withLock { asked } }

    private let state = NSLock()
    private var isStopped = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() { state.withLock { isStopped = true } }

    override func startLoading() {
        guard let url = request.url, let target = URL(string: Self.target) else { return }
        Self.lock.withLock { Self.asked.append(url.absoluteString) }
        guard url != target, let redirect = HTTPURLResponse(
            url: url, statusCode: 307, httpVersion: "HTTP/1.1", headerFields: ["Location": Self.target])
        else {
            finish(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [:]))
            return
        }
        client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: target), redirectResponse: redirect)
        // A redirect that is not followed is the answer. The loading system has stopped this by then
        // if it took it as one, or if it followed.
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) { [self] in
            if !state.withLock({ isStopped }) { finish(redirect) }
        }
    }

    private func finish(_ response: HTTPURLResponse?) {
        guard let response else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"ok":true}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

/// The real transport against a server that redirects.
@Suite(.serialized)
struct RedirectTests {
    private struct Echo: Decodable { let ok: Bool }

    private func api() throws -> APIClient {
        let configuration = URLSessionTransport.defaultConfiguration()
        configuration.protocolClasses = [RedirectingServer.self]
        return APIClient(
            origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")),
            transport: URLSessionTransport(configuration: configuration))
    }

    @Test("a redirect is not followed: the change it names is never asked for, and the 307 is the answer")
    func post() async throws {
        let api = try api()
        await #expect(throws: APIError.http(status: 307, code: nil)) {
            let _: Echo = try await api.post("/api/gate/auth/logout", body: NoFields())
        }
        #expect(RedirectingServer.addresses.contains("https://eido.example.invalid/api/gate/auth/logout"))
        #expect(!RedirectingServer.addresses.contains(RedirectingServer.target))
    }

    @Test("a streamed request follows none either")
    func stream() async throws {
        let api = try api()
        await #expect(throws: APIError.http(status: 307, code: nil)) {
            _ = try await api.postEventStream("/api/core/ask", body: NoFields())
        }
        #expect(!RedirectingServer.addresses.contains(RedirectingServer.target))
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

    @Test("only a 4xx that is no word of a lost answer says that a change did not happen", arguments: [
        (APIError.http(status: 400, code: nil), false), (.http(status: 409, code: "already_decided"), false),
        (.http(status: 307, code: nil), true), (.http(status: 500, code: "already_decided"), true),
        (.http(status: 503, code: nil), true), (.unreachable, true), (.interrupted, true), (.invalidResponse, true),
        (.http(status: 409, code: "unconfirmed"), true),
    ])
    func unclear(error: APIError, isUnclear: Bool) {
        #expect(APIError.isUnclear(error) == isUnclear)
    }
}
