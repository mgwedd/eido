import Foundation

/// How the copy of the device whose session asks stands (`GatePocketMine`).
struct PocketMine: Decodable, Equatable, Sendable {
    enum State: String, Decodable, Sendable { case off, waiting, on }

    let state: State
    /// With `off`, the last one there was.
    let generation: Int?
    let maxAgeDays: Int?
    let sealed: String?

    /// The copy to take into use. Nil unless it is on and whole.
    func offer(for credentialId: String) -> PocketOffer? {
        guard state == .on, let generation, generation > 0, let maxAgeDays, (1...90).contains(maxAgeDays),
              let sealed = sealed.flatMap(Base64URL.decode)
        else { return nil }
        return PocketOffer(credentialId: credentialId, generation: generation, maxAgeDays: maxAgeDays, sealed: sealed)
    }
}

extension GateClient {
    func pocketMine() async throws -> PocketMine { try await api.get("/api/gate/pocket/mine") }

    /// Turns this iPhone's copy off. It only takes away, so the session is enough.
    func pocketDisable(fingerprint: String) async throws {
        struct Body: Encodable { let fingerprint: String }
        struct List: Decodable {}
        let _: List = try await api.post("/api/gate/pocket/disable", body: Body(fingerprint: fingerprint))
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
        case 410 where APIClient.errorCode(in: data) == "pocket_off": throw Problem.turnedOff
        case 401: throw Problem.unknownTicket
        case 404: throw Problem.gone
        case 503: throw Problem.busy
        default: throw Problem.refused(response.statusCode)
        }
    }
}
