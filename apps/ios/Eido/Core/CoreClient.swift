import Foundation

/// Core's read and ask routes (`/api/core/...`) behind the tailnet's `serve` proxy.
struct CoreClient: Sendable {
    let api: APIClient

    /// A question is 1 to 2000 characters. Core answers in one JSON response, after the local
    /// model has read the matches, which can take a while.
    func ask(_ question: String) async throws -> AskAnswer {
        try await api.post("/api/core/ask", body: AskRequest(question: question), timeout: 180)
    }

    func search(_ query: String, limit: Int) async throws -> [ConversationSearchResponse.Hit] {
        let path = "/api/core/conversations/search?q=\(Self.encode(query))&limit=\(limit)"
        let response: ConversationSearchResponse = try await api.get(path)
        return response.hits
    }

    func conversation(id: String) async throws -> Conversation {
        try await api.get("/api/core/conversations/\(Self.encode(id))")
    }

    /// Percent-encodes everything but the unreserved characters, so `+`, `&` and `/` in a query
    /// or an id cannot change the request.
    static func encode(_ text: String) -> String {
        // `CharacterSet.alphanumerics` includes non-ASCII letters, so the set is spelled out.
        let allowed = CharacterSet(
            charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        return text.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }
}
