import Foundation

/// The demo's stand-in for the Mac: it answers the app's own requests from made-up data held in
/// memory, inside the app. It opens no connection, and leaving the demo drops it.
///
/// It exists so that someone without a Mac, an App Store reviewer included, can try every screen.
/// It is reached only from "Try the demo" on the first screen and says so on every screen.
final class DemoServer: HTTPTransport, @unchecked Sendable {
    /// `.invalid` never resolves, so even a request that escaped the demo could reach nothing.
    static let origin = ServerOrigin(host: "demo.eido.invalid")

    private let lock = NSLock()
    private var world: DemoWorld
    /// The demo's Mac is out of reach, as when a laptop is shut.
    private var isAway = false

    /// With `phone` it has a copy for that iPhone, and says yes to a new one.
    init(now: Date = Date(), phone: DemoPhone? = nil) { world = DemoWorld(now: now, phone: phone) }

    func goAway(_ isAway: Bool) { lock.withLock { self.isAway = isAway } }
    var isReachable: Bool { !lock.withLock { isAway } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if lock.withLock({ isAway }) { throw URLError(.cannotConnectToHost) }
        // Long enough for the wait to be seen, as on a real connection.
        try await Task.sleep(for: .milliseconds(120))
        let asked = DemoRequest(request)
        let reply = lock.withLock { answer(asked) }
        return (reply.body, try Self.response(to: request, status: reply.status, type: "application/json"))
    }

    func stream(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, Error>) {
        if lock.withLock({ isAway }) { throw URLError(.cannotConnectToHost) }
        let asked = DemoRequest(request)
        let events = lock.withLock { DemoChat.stream(asked, &world) }
        let response = try Self.response(to: request, status: 200, type: "text/event-stream")
        return (response, AsyncThrowingStream { continuation in
            let writing = Task {
                for event in events {
                    try? await Task.sleep(for: .milliseconds(45))
                    guard !Task.isCancelled, !self.lock.withLock({ DemoChat.isStopped(asked, self.world) }) else { break }
                    continuation.yield(Data(event.utf8))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in writing.cancel() }
        })
    }

    private func answer(_ request: DemoRequest) -> DemoReply {
        let parts: [(DemoRequest, inout DemoWorld) -> DemoReply?] = [
            DemoApprovals.answer, DemoDay.answer, DemoActivity.answer, DemoLibrary.answer,
            DemoAccess.answer, DemoClean.answer, DemoConnections.answer, DemoSettings.answer, DemoSetup.answer,
            DemoUpdate.answer, DemoEditing.answer, DemoOutside.answer, DemoKept.answer, DemoPocket.answer,
            DemoChat.answer,
        ]
        for part in parts {
            if let reply = part(request, &world) { return reply }
        }
        return .refuse(404, "not_found")
    }

    private static func response(to request: URLRequest, status: Int, type: String) throws -> HTTPURLResponse {
        guard let url = request.url,
              let response = HTTPURLResponse(
                url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": type])
        else { throw APIError.invalidResponse }
        return response
    }
}

/// One request to the demo, taken apart: `GET /api/gate/approvals` is `method` and `path`.
struct DemoRequest {
    let method: String
    /// The path split at its slashes, percent-decoded: `["api", "gate", "approvals"]`.
    let path: [String]
    let query: [String: String]
    let body: JSONValue

    init(_ request: URLRequest) {
        method = request.httpMethod ?? "GET"
        let parts = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        path = (parts?.path ?? "").split(separator: "/").map(String.init)
        query = Dictionary(
            (parts?.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { first, _ in first })
        body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } ?? .null
    }

    /// True for this method and path. `*` stands for any one part, such as an id.
    func matches(_ method: String, _ pattern: String) -> Bool {
        let wanted = pattern.split(separator: "/")
        return self.method == method && wanted.count == path.count
            && zip(wanted, path).allSatisfy { $0 == "*" || $0 == $1 }
    }
}

struct DemoReply {
    let status: Int
    let body: Data

    static func ok(_ value: JSONValue) -> DemoReply {
        DemoReply(status: 200, body: (try? JSONEncoder().encode(value)) ?? Data())
    }

    /// An error in the shape the gate and core send.
    static func refuse(_ status: Int, _ code: String) -> DemoReply {
        let error: JSONValue = ["error": ["code": .string(code), "message": "The demo could not do that."]]
        return DemoReply(status: status, body: (try? JSONEncoder().encode(error)) ?? Data())
    }
}

/// Everything the demo holds. Each part belongs to the file that answers for it.
struct DemoWorld {
    let now: Date
    var approvals: DemoApprovals.State
    var activity: DemoActivity.State
    var day: DemoDay.State
    var library: DemoLibrary.State
    var access: DemoAccess.State
    var clean: DemoClean.State
    var connections: DemoConnections.State
    var settings: DemoSettings.State
    var setup: DemoSetup.State
    var update: DemoUpdate.State
    var chat: DemoChat.State
    var kept: DemoKept.State
    var pocket: DemoPocket.State

    init(now: Date, phone: DemoPhone? = nil) {
        self.now = now
        approvals = .init(now: now)
        activity = .init(now: now)
        day = .init(now: now)
        library = .init(now: now)
        access = .init(now: now)
        clean = .init(now: now)
        connections = .init(now: now)
        settings = .init(now: now)
        setup = .init(now: now)
        update = .init(now: now)
        chat = .init(now: now)
        kept = .init(now: now)
        pocket = .init(now: now, phone: phone)
    }

    /// The date `hour:minute` on the day `offset` days from today, in this iPhone's time zone.
    func at(_ hour: Int, _ minute: Int = 0, day offset: Int = 0) -> Date {
        let calendar = Calendar.current
        let start = calendar.date(byAdding: .day, value: offset, to: calendar.startOfDay(for: now)) ?? now
        return calendar.date(byAdding: .minute, value: hour * 60 + minute, to: start) ?? start
    }
}

/// A date as the gate and core write it.
func demoStamp(_ date: Date) -> JSONValue {
    .string(date.formatted(.iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted)))
}
