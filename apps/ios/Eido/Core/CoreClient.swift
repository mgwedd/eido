import Foundation

/// Core's read and ask routes (`/api/core/...`) behind the tailnet's `serve` proxy.
struct CoreClient: Sendable {
    let api: APIClient

    /// Asks a question, 1 to 2000 characters, and streams the answer. `onText` hears the answer's
    /// text as the model writes it, in order. That text is provisional: core checks the finished
    /// answer (citations, counts) and sends it last, and the returned answer replaces whatever
    /// `onText` showed. A stream that ends without that answer, or with an `error` event, throws
    /// `APIError.invalidResponse`; one that breaks throws `APIError.unreachable`. A core that
    /// answers in plain JSON instead is read the same way, without any `onText` call. With a
    /// `conversationId` the question continues that thread; without one it continues core's
    /// default thread. `spoken` tells core that the owner asked out loud and hears the answer.
    func ask(
        _ question: String, conversationId: String? = nil, spoken: Bool = false,
        onText: @MainActor (String) -> Void
    ) async throws -> AskAnswer {
        let (isEventStream, pieces) = try await api.postEventStream(
            "/api/core/ask",
            body: AskRequest(
                question: question, conversationId: conversationId, spoken: spoken ? true : nil),
            timeout: 180)
        var reader = ServerSentEventReader()
        var whole = Data()
        do {
            for try await piece in pieces {
                guard isEventStream else {
                    whole.append(piece)
                    continue
                }
                for event in reader.feed(piece) {
                    switch event.name {
                    case "delta":
                        guard let text = try? JSONDecoder().decode(Delta.self, from: Data(event.data.utf8)).text
                        else { throw APIError.invalidResponse }
                        await onText(text)
                    case "final":
                        guard let answer = try? JSONDecoder().decode(AskAnswer.self, from: Data(event.data.utf8))
                        else { throw APIError.invalidResponse }
                        return answer
                    case "error":
                        // The session ended while the answer was written.
                        if let refusal = try? JSONDecoder().decode(StreamError.self, from: Data(event.data.utf8)),
                           refusal.error.code == "unauthenticated" {
                            throw APIError.http(status: 401, code: refusal.error.code)
                        }
                        throw APIError.invalidResponse
                    default:
                        continue
                    }
                }
            }
        } catch {
            throw APIClient.mapped(error)
        }
        guard !isEventStream, let answer = try? JSONDecoder().decode(AskAnswer.self, from: whole) else {
            throw APIError.invalidResponse
        }
        return answer
    }

    private struct Delta: Decodable { let text: String }

    private struct StreamError: Decodable {
        struct Body: Decodable { let code: String }
        let error: Body
    }

    /// Proposes one follow-up intent: core hands it to the gate, which stores it for the owner's
    /// signed approval (tier `approval`) or runs it on its own policy (`auto`). Nothing here signs
    /// or approves. A `forbidden` intent was not stored.
    func propose(_ intent: JSONValue) async throws -> IntentProposalResult {
        try await api.post("/api/core/intents", body: IntentProposalRequest(intent: intent))
    }

    func search(_ query: String, limit: Int) async throws -> [ConversationSearchResponse.Hit] {
        let path = "/api/core/conversations/search?q=\(Self.encode(query))&limit=\(limit)"
        let response: ConversationSearchResponse = try await api.get(path)
        return response.hits
    }

    /// The `limit` most recently active Ask threads, newest first (1 to 100).
    func conversations(limit: Int) async throws -> [ConversationList.Summary] {
        let list: ConversationList = try await api.get("/api/core/conversations?limit=\(limit)")
        return list.conversations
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
