import Foundation

/// The demo's updates: a newer version is ready. Approved, it runs through its parts in about half a
/// minute, is away for a few seconds of it as the real one is, and ends well.
enum DemoUpdate {
    struct State {
        var running = DemoUpdate.old
        var runningSince: Date
        var lookedAt: Date
        /// Set by "Look again": the look takes a few seconds.
        var looksUntil = Date.distantPast
        var offer: String? = DemoUpdate.new
        var offerEndsAt: Date
        var approvedAt: Date?
        var last: Last?

        init(now: Date) {
            runningSince = now.addingTimeInterval(-19 * 86_400)
            lookedAt = now.addingTimeInterval(-5 * 3600)
            offerEndsAt = now.addingTimeInterval(DemoUpdate.offerLasts)
        }
    }

    struct Last {
        let at: Date
        var isSeen = false
    }

    /// Where an approved update is, so many seconds after the approval.
    enum Moment: Equatable {
        case phase(String), away, over

        static func at(_ seconds: TimeInterval) -> Moment {
            switch seconds {
            case ..<4: .phase("getting")
            case ..<10: .phase("building")
            case ..<13: .phase("stopping")
            case ..<22: .away
            case ..<26: .phase("starting")
            default: .over
            }
        }
    }

    private static let old = "3f1c9a7be204d5861f7a90c2be6d13485a9e07cd"
    private static let new = "b82e4d06a15f73c9e0d4876b2fa1c35e9d60478a"
    private static let offerLasts: TimeInterval = 30 * 60
    private static let target = "stack_update:install"

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        reply(request, &world.update, now: Date())
    }

    static func reply(_ request: DemoRequest, _ state: inout State, now: Date) -> DemoReply? {
        if request.matches("GET", "/api/gate/update") { return view(&state, now) }
        if request.matches("POST", "/api/gate/update/look") {
            state.looksUntil = now.addingTimeInterval(3)
            state.lookedAt = now
            return view(&state, now)
        }
        if request.matches("POST", "/api/gate/update/seen") {
            state.last?.isSeen = true
            return view(&state, now)
        }
        if request.matches("POST", "/api/gate/update/prepare") {
            guard let offer = state.offer, request.body["commit"]?.string == offer else { return .refuse(404, "not_found") }
            return .ok(DemoConnections.prepared(target: target, payload: payload(offer, state)))
        }
        if request.matches("POST", "/api/gate/update/complete") {
            guard let offer = state.offer, request.body["payload"]?.string == CanonicalJSON.text(payload(offer, state)) else {
                return .refuse(404, "not_found")
            }
            state.approvedAt = now
            state.offer = nil
            return view(&state, now)
        }
        return nil
    }

    private static func payload(_ offer: String, _ state: State) -> JSONValue {
        [
            "action": "update.install", "commit": .string(offer), "expiresAt": demoStamp(state.offerEndsAt),
            "from": .string(state.running), "offer": .string(DemoConnections.nonce),
        ]
    }

    private static func view(_ state: inout State, _ now: Date) -> DemoReply {
        var run: JSONValue?
        if let approvedAt = state.approvedAt {
            switch Moment.at(now.timeIntervalSince(approvedAt)) {
            // What a proxy answers for a server that is down.
            case .away: return DemoReply(status: 502, body: Data())
            case .phase(let phase): run = ["commit": .string(new), "phase": .string(phase), "startedAt": demoStamp(approvedAt)]
            case .over:
                state.approvedAt = nil
                state.running = new
                state.runningSince = now
                state.last = Last(at: now)
            }
        }
        // A new offer in place of one that is about to run out.
        if state.offerEndsAt.timeIntervalSince(now) < 180 { state.offerEndsAt = now.addingTimeInterval(offerLasts) }
        var view: [String: JSONValue] = [
            "running": ["commit": .string(state.running), "since": demoStamp(state.runningSince)], "daily": false,
            "looking": .bool(now < state.looksUntil), "lookedAt": demoStamp(state.lookedAt),
        ]
        if let run { view["run"] = run }
        if let offer = state.offer { view["offer"] = offered(offer, state) }
        if let last = state.last {
            view["last"] = [
                "from": .string(old), "commit": .string(new), "result": "installed", "at": demoStamp(last.at), "news": news,
                "seen": .bool(last.isSeen),
            ]
        }
        return .ok(.object(view))
    }

    private static func offered(_ commit: String, _ state: State) -> JSONValue {
        [
            "id": .string(DemoConnections.nonce), "from": .string(state.running), "expiresAt": demoStamp(state.offerEndsAt),
            "commit": .string(commit), "news": news,
            "details": ["Shorter wait before the first word of an answer", "Clearer names in the activity list"],
            "more": 6, "databaseChanges": true, "macSteps": [], "testsNotRun": [],
        ]
    }

    private static let news: JSONValue = [
        ["title": "Replies in your own voice", "text": "A drafted reply sounds like the mail you wrote before.", "kind": "new"],
        ["title": "Bills from photos", "text": "A photo of a bill gives its amount and date.", "kind": "new"],
        ["title": "Faster search", "text": "Finding a document takes about half the time.", "kind": "better"],
        ["title": "All-day events", "text": "They no longer show a day early after a flight.", "kind": "fixed"],
    ]
}
