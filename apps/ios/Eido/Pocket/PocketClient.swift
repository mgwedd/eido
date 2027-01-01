import Foundation

/// How the copy of the device whose session asks stands (`GatePocketMine`).
struct PocketMine: Decodable, Equatable, Sendable {
    enum State: String, Decodable, Sendable { case off, waiting, on }

    let state: State
    /// With `off`, the last one there was.
    let generation: Int?
    let maxAgeDays: Int?
    let sealed: String?
    /// With `on`: this iPhone asked for a new copy with another key, and no passkey has allowed it yet.
    let askedAgainAt: String?

    /// The copy to take into use. Nil unless it is on and whole.
    func offer(for credentialId: String) -> PocketOffer? {
        guard state == .on, let generation, generation > 0, let maxAgeDays, (1...90).contains(maxAgeDays),
              let sealed = sealed.flatMap(Base64URL.decode)
        else { return nil }
        return PocketOffer(credentialId: credentialId, generation: generation, maxAgeDays: maxAgeDays, sealed: sealed)
    }
}

/// What the gate says before this iPhone sends anything it kept (`GatePocketMeet`).
struct PocketMeeting: Decodable, Equatable, Sendable {
    let ok: Bool
    let head: PocketHead
}

extension GateClient {
    func pocketMine() async throws -> PocketMine { try await api.get("/api/gate/pocket/mine") }

    /// Turns this iPhone's copy off. It only takes away, so the session is enough.
    func pocketDisable(fingerprint: String) async throws {
        struct Body: Encodable { let fingerprint: String }
        struct List: Decodable {}
        do {
            let _: List = try await api.post("/api/gate/pocket/disable", body: Body(fingerprint: fingerprint))
        } catch APIError.http(status: 404, _) {
            // Nothing is on for this iPhone, which is what was asked for.
        }
    }

    /// Shows the gate the newest row of its log that this iPhone has seen, and the nonces of the yeses it
    /// sent without hearing an answer. When the gate has no such row, it runs from an older copy of its
    /// database, and every yes signed before is over. It takes a yes from away only after this.
    func pocketMeet(seen: PocketHead?, unanswered: [String]) async throws -> PocketMeeting {
        let row: JSONValue = seen.map { ["seq": .number(Double($0.seq)), "rowHash": .string($0.rowHash)] } ?? .null
        let body: JSONValue = ["seen": row, "unanswered": .array(unanswered.map(JSONValue.string))]
        return try await api.post("/api/gate/pocket/meet", body: body)
    }
}

/// An answer to something from the outbox, whatever its status. A refusal says there what became of it.
struct PocketReply: Sendable {
    let status: Int
    let data: Data
    let body: JSONValue

    var code: String? { APIClient.errorCode(in: data) }
    /// A field of a refusal, which core puts under `error` and the gate does not.
    func detail(_ key: String) -> String? { (body["error"] ?? body)[key]?.string }
}

extension APIClient {
    /// `APIError.unreachable` says that nothing left this iPhone, `.interrupted` that it may have arrived.
    func pocketPost(_ path: String, body: some Encodable, timeout: TimeInterval) async throws -> PocketReply {
        guard let url = origin.url(path) else { throw APIError.invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(body)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            let (data, response) = try await transport.send(request)
            let body = try? JSONDecoder().decode(JSONValue.self, from: data)
            return PocketReply(status: response.statusCode, data: data, body: body ?? .null)
        } catch {
            throw Self.wasNeverSent(error) ? APIError.unreachable : APIError.interrupted
        }
    }
}

/// Fetches sealed files from core with the ticket. It sends no session, and what it gets can't be read
/// without the copy key.
struct PocketClient: Sendable {
    enum Problem: Error, Equatable {
        /// This copy was turned off on the Mac: the one answer that erases it here.
        case turnedOff
        /// The Mac does not know the ticket. It may have been restored, so nothing is erased.
        case unknownTicket
        /// Nothing is ready yet.
        case busy
        case offline
        /// The file is gone: a newer copy took its place while this one was fetched.
        case gone
        case refused(Int)
    }

    /// How much of a file is asked for at a time, so that a connection that breaks loses little.
    static let pieceBytes = 1 << 20

    let origin: ServerOrigin
    let transport: any HTTPTransport

    func index(ticket: Data) async throws -> PocketIndex {
        let (data, _) = try await send("/api/core/pocket/index", ticket: ticket, range: nil)
        guard data.count <= PocketFormat.mostIndexBytes,
              let index = try? JSONDecoder().decode(PocketIndex.self, from: data), index.isSound
        else { throw PocketError.unreadable }
        return index
    }

    /// The next piece of a file from `offset`, and where it starts: at 0 when the Mac sent all of it.
    func piece(of blob: PocketBlob, from offset: Int, ticket: Data) async throws -> (offset: Int, data: Data) {
        let last = min(offset + Self.pieceBytes, blob.bytes) - 1
        let (data, response) = try await send(
            "/api/core/pocket/blobs/\(blob.sha256)", ticket: ticket, range: "bytes=\(offset)-\(last)")
        if response.statusCode == 206 {
            guard Self.start(of: response) == offset, !data.isEmpty, offset + data.count <= blob.bytes
            else { throw PocketError.damaged }
            return (offset, data)
        }
        guard data.count == blob.bytes else { throw PocketError.damaged }
        return (0, data)
    }

    /// Where a partial answer says that it starts: `bytes 1048576-2097151/9000000`.
    private static func start(of response: HTTPURLResponse) -> Int? {
        guard let range = response.value(forHTTPHeaderField: "Content-Range"), range.hasPrefix("bytes ") else { return nil }
        return range.dropFirst("bytes ".count).split(separator: "-").first.flatMap { Int($0) }
    }

    /// The hash of the ticket that the Mac says is over. Nil for any other answer.
    private static func ended(in data: Data) -> String? {
        struct Body: Decodable {
            struct Detail: Decodable {
                let code: String
                let ticketSha256: String?
            }
            let error: Detail
        }
        guard let error = try? JSONDecoder().decode(Body.self, from: data).error, error.code == "pocket_off"
        else { return nil }
        return error.ticketSha256
    }

    private func send(_ path: String, ticket: Data, range: String?) async throws -> (Data, HTTPURLResponse) {
        guard let url = origin.url(path) else { throw PocketError.unreadable }
        var request = URLRequest(url: url, timeoutInterval: 60)
        // The ticket is all it needs, so the session stays out of it, also of a request made at night.
        request.httpShouldHandleCookies = false
        request.setValue("Pocket \(Base64URL.encode(ticket))", forHTTPHeaderField: "Authorization")
        if let range { request.setValue(range, forHTTPHeaderField: "Range") }
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await transport.send(request)
        } catch {
            if APIClient.mapped(error) is CancellationError { throw CancellationError() }
            throw Problem.offline
        }
        switch response.statusCode {
        case 200, 206: return (data, response)
        case 410 where Self.ended(in: data) == PocketFormat.sha256(ticket): throw Problem.turnedOff
        case 401: throw Problem.unknownTicket
        case 404: throw Problem.gone
        case 503: throw Problem.busy
        default: throw Problem.refused(response.statusCode)
        }
    }
}
