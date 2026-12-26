import Foundation

/// An answer other than success, with what core says about it.
struct SettingsRefusal: Error, Equatable, Sendable {
    let status: Int
    let code: String?
    /// The fields core did not accept.
    var fields: [Field] = []
    /// What still uses the thing that was to be removed.
    var referencedBy: [String] = []

    struct Field: Decodable, Equatable, Sendable {
        let field: String
        let message: String
    }
}

/// The settings routes that change something in place, which `get` and `post` do not cover.
extension APIClient {
    enum ChangeMethod: String, Sendable { case post = "POST", put = "PUT", patch = "PATCH", delete = "DELETE" }

    /// Sends a change once and returns the answer as it came, whatever its status. Throws
    /// `APIError.unreachable` when there was none, so the caller knows it may have happened.
    func exchange(
        _ method: ChangeMethod, _ path: String, body: Data?, timeout: TimeInterval = 15
    ) async throws -> (status: Int, body: Data) {
        guard let url = origin.url(path) else { throw APIError.invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method.rawValue
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        do {
            let (data, response) = try await transport.send(request)
            return (response.statusCode, data)
        } catch {
            throw Self.mapped(error)
        }
    }

    /// A change that answers with the thing it changed.
    func change<Body: Encodable & Sendable, Answer: Decodable & Sendable>(
        _ method: ChangeMethod, _ path: String, body: Body
    ) async throws -> Answer {
        let sent = try JSONEncoder().encode(body)
        let answer = try await exchange(method, path, body: sent)
        guard (200..<300).contains(answer.status) else { throw Self.refusal(answer.status, answer.body) }
        guard let value = try? JSONDecoder().decode(Answer.self, from: answer.body) else { throw APIError.invalidResponse }
        return value
    }

    /// A change that answers with nothing.
    func remove(_ path: String) async throws {
        let answer = try await exchange(.delete, path, body: nil)
        guard (200..<300).contains(answer.status) else { throw Self.refusal(answer.status, answer.body) }
    }

    private static func refusal(_ status: Int, _ body: Data) -> SettingsRefusal {
        struct ErrorBody: Decodable {
            struct Detail: Decodable {
                let code: String
                let fields: [SettingsRefusal.Field]?
                let referencedBy: [String]?
            }
            let error: Detail
        }
        let detail = try? JSONDecoder().decode(ErrorBody.self, from: body).error
        return SettingsRefusal(
            status: status, code: detail?.code, fields: detail?.fields ?? [], referencedBy: detail?.referencedBy ?? [])
    }
}
