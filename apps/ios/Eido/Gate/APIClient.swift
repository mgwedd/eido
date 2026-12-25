import Foundation

/// One HTTP exchange. The app uses `URLSessionTransport`; tests pass a fake.
protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
    /// The response head, then the body as it arrives, in pieces of any size.
    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, Error>)
}

/// `URLSession` with the default cookie storage. The gate's session cookies
/// (`eido_gate_session`, `eido_web_session`) are HttpOnly and live in `HTTPCookieStorage`; the app
/// reads them only to end their session, and sends no bearer token (ADR 0016).
struct URLSessionTransport: HTTPTransport {
    private let session: URLSession

    init(configuration: URLSessionConfiguration = Self.defaultConfiguration()) {
        session = URLSession(configuration: configuration)
    }

    static func defaultConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.httpCookieStorage = .shared
        configuration.httpShouldSetCookies = true
        configuration.waitsForConnectivity = false
        return configuration
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request, delegate: NoRedirects())
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        return (data, http)
    }

    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, Error>) {
        let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirects())
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        let body = AsyncThrowingStream<Data, Error> { continuation in
            let reading = Task {
                do {
                    // One piece per line: an event ends at a blank line, so the reader sees each
                    // line as soon as it is complete.
                    var line = Data()
                    for try await byte in bytes {
                        line.append(byte)
                        if byte == 0x0A {
                            continuation.yield(line)
                            line = Data()
                        }
                    }
                    if !line.isEmpty { continuation.yield(line) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in reading.cancel() }
        }
        return (http, body)
    }
}

/// Follows no redirect, so the 3xx itself is the answer. The gate and core send none, and following
/// one would let a server turn a harmless request into an approval, or send it to another host.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? { nil }
}

enum APIError: Error, Equatable {
    /// No answer: offline, off the tailnet, or a timeout.
    case unreachable
    /// A streamed request was sent, and the connection broke before its answer was whole.
    case interrupted
    /// A non-2xx answer. `code` is the `error.code` of the body when it has one.
    case http(status: Int, code: String?)
    /// A 2xx answer that does not match the schema.
    case invalidResponse

    /// True when a change that was sent may have happened all the same. Only a 4xx says that it did
    /// not: anything else is no answer, one that can't be read, or a server that failed on the way.
    /// `unconfirmed` is core saying that it got no answer itself.
    static func isUnclear(_ error: any Error) -> Bool {
        switch error {
        case APIError.http(_, "unconfirmed"): true
        case APIError.http(let status, _): !(400..<500).contains(status)
        case let refusal as SettingsRefusal: !(400..<500).contains(refusal.status)
        case APIError.unreachable, APIError.interrupted, APIError.invalidResponse, is CancellationError: true
        default: false
        }
    }
}

/// JSON over HTTPS to one origin, for the gate (`/api/gate`) and core (`/api/core`).
struct APIClient: Sendable {
    let origin: ServerOrigin
    let transport: any HTTPTransport

    func get<Response: Decodable>(
        _ path: String, as type: Response.Type = Response.self, timeout: TimeInterval = 15
    ) async throws -> Response {
        try await perform(try request(path, method: "GET", body: nil, timeout: timeout))
    }

    /// With `cookies`, the header of a session that is no longer stored, the request sends those in
    /// place of the stored ones and stores none from the answer.
    func post<Body: Encodable, Response: Decodable>(
        _ path: String, body: Body, carrying cookies: [String: String]? = nil, timeout: TimeInterval = 15
    ) async throws -> Response {
        let data = try JSONEncoder().encode(body)
        var urlRequest = try request(path, method: "POST", body: data, timeout: timeout)
        if let cookies {
            urlRequest.httpShouldHandleCookies = false
            for (name, value) in cookies { urlRequest.setValue(value, forHTTPHeaderField: name) }
        }
        return try await perform(urlRequest)
    }

    /// A POST whose answer may arrive as a server-sent event stream. A reply that is not a stream
    /// (an older core) is returned whole as a single piece, so the caller reads one JSON answer
    /// the same way. `APIError.unreachable` means that the request never left.
    func postEventStream<Body: Encodable>(
        _ path: String, body: Body, timeout: TimeInterval = 15
    ) async throws -> (isEventStream: Bool, pieces: AsyncThrowingStream<Data, Error>) {
        let data = try JSONEncoder().encode(body)
        var urlRequest = try request(path, method: "POST", body: data, timeout: timeout)
        urlRequest.setValue("text/event-stream, application/json", forHTTPHeaderField: "Accept")
        let response: HTTPURLResponse
        let pieces: AsyncThrowingStream<Data, Error>
        do {
            (response, pieces) = try await transport.stream(urlRequest)
        } catch {
            if Self.wasNeverSent(error) { throw APIError.unreachable }
            throw Self.mappedAfterSending(error)
        }
        guard (200..<300).contains(response.statusCode) else {
            var failure = Data()
            do { for try await piece in pieces { failure.append(piece) } } catch { throw Self.mappedAfterSending(error) }
            throw APIError.http(status: response.statusCode, code: Self.errorCode(in: failure))
        }
        let type = response.value(forHTTPHeaderField: "Content-Type") ?? ""
        return (type.hasPrefix("text/event-stream"), pieces)
    }

    /// What a failure while sending or reading means to the caller.
    static func mapped(_ error: any Error) -> any Error {
        switch error {
        case is CancellationError: CancellationError()
        case let error as URLError where error.code == .cancelled: CancellationError()
        case let error as APIError: error
        default: APIError.unreachable
        }
    }

    /// The same for a request that left: a connection that broke says nothing about what became of it.
    static func mappedAfterSending(_ error: any Error) -> any Error {
        let known = Self.mapped(error)
        if case APIError.unreachable = known { return APIError.interrupted }
        return known
    }

    /// No connection was made, so nothing was sent. A timeout does not say that.
    private static func wasNeverSent(_ error: any Error) -> Bool {
        guard let code = (error as? URLError)?.code else { return false }
        let beforeSending: [URLError.Code] = [
            .notConnectedToInternet, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .dataNotAllowed,
            .internationalRoamingOff, .callIsActive,
        ]
        return beforeSending.contains(code)
    }

    private func request(
        _ path: String, method: String, body: Data?, timeout: TimeInterval
    ) throws -> URLRequest {
        guard let url = origin.url(path) else { throw APIError.invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func perform<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await transport.send(request)
        } catch {
            throw Self.mapped(error)
        }
        guard (200..<300).contains(response.statusCode) else {
            throw APIError.http(status: response.statusCode, code: Self.errorCode(in: data))
        }
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            throw APIError.invalidResponse
        }
    }

    private struct ErrorBody: Decodable {
        struct Detail: Decodable { let code: String }
        let error: Detail
    }

    /// Core sends `{"error": {"code": …}}` and the gate `{"code": …}`.
    private static func errorCode(in data: Data) -> String? {
        (try? JSONDecoder().decode(ErrorBody.self, from: data).error.code)
            ?? (try? JSONDecoder().decode(ErrorBody.Detail.self, from: data).code)
    }
}
