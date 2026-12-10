import Foundation

/// One HTTP exchange. The app uses `URLSessionTransport`; tests pass a fake.
protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// `URLSession` with the default cookie storage. The gate's session cookies
/// (`eido_gate_session`, `eido_web_session`) are HttpOnly and live in `HTTPCookieStorage`; the app
/// never reads them and sends no bearer token (ADR 0016).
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
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        return (data, http)
    }
}

enum APIError: Error, Equatable {
    /// No answer: offline, off the tailnet, or a timeout.
    case unreachable
    /// A non-2xx answer. `code` is the `error.code` of the body when it has one.
    case http(status: Int, code: String?)
    /// A 2xx answer that does not match the schema.
    case invalidResponse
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

    func post<Body: Encodable, Response: Decodable>(
        _ path: String, body: Body, timeout: TimeInterval = 15
    ) async throws -> Response {
        let data = try JSONEncoder().encode(body)
        return try await perform(try request(path, method: "POST", body: data, timeout: timeout))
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
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError.unreachable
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

    private static func errorCode(in data: Data) -> String? {
        try? JSONDecoder().decode(ErrorBody.self, from: data).error.code
    }
}
