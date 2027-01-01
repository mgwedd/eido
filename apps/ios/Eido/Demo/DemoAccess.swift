import Foundation

/// The demo's rules for who gets what: short summaries for Claude, every word of what the marina
/// writes, and nothing about health or money. Closing is stored at once and opening once it is signed,
/// as the gate has it.
enum DemoAccess {
    struct State {
        fileprivate var book: AccessBook
        /// What was signed last, while something was closed since.
        fileprivate var signed: AccessBook?

        init(now: Date) { book = DemoAccess.book }

        fileprivate var hash: String {
            let layers = [signed, book].compactMap { $0?.json }
            return ApprovalChallenge.hash(of: CanonicalJSON.text(.array(layers)))
        }
    }

    private static let all = AccessHide.allCases

    private static let book = AccessBook(
        edition: 1, dial: 3,
        groups: [
            AccessGroup(id: "health", kind: .topic, name: "Health", match: [], about: "doctors, medicine and how someone feels",
                        areas: [.email, .texts, .calendar, .docs]),
            AccessGroup(id: "marina", kind: .company, name: "Harbor Marina", match: ["harbormarina.example.com"], about: "", areas: []),
            AccessGroup(id: "ada", kind: .person, name: "Ada Moreau", match: ["ada@example.com"], about: "", areas: []),
        ],
        lines: [
            AccessLine(party: "claude", thing: "area:money", see: 0, hide: all, act: 0),
            AccessLine(party: "claude", thing: "area:todos", see: 100, hide: [.numbers], act: 2),
            AccessLine(party: "claude", thing: "group:health", see: 0, hide: all, act: 0),
            AccessLine(party: "claude", thing: "group:marina", see: 100, hide: [.numbers]),
            AccessLine(party: "eido", thing: "area:calendar", act: 1),
        ])

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/access") { return .ok(view(world.access)) }
        if request.matches("POST", "/api/gate/stand-ins/find") { return .ok(standIns(request.body["find"]?.string)) }
        if request.matches("POST", "/api/gate/stand-ins/reset") { return .ok(standIns(nil)) }
        if request.matches("POST", "/api/gate/access/prepare") {
            guard isCurrent(request.body, world) else { return .refuse(409, "stale") }
            return prepared(request.body)
        }
        if request.matches("POST", "/api/gate/access/prepare/tools") {
            guard isCurrent(request.body, world) else { return .refuse(409, "stale") }
            return .ok(["tools": []])
        }
        if request.matches("POST", "/api/gate/access/complete") { return open(request.body["value"] ?? .null, &world) }
        if request.matches("POST", "/api/gate/access/close/drops") { return .ok(["drops": []]) }
        if request.matches("POST", "/api/gate/access/close") { return close(request.body, &world) }
        return nil
    }

    /// Two people Claude knows by a stand-in only.
    private static func standIns(_ find: String?) -> JSONValue {
        let people = [
            ("[Person KQR26]", "Dana Whitlock", "dana@yard.example.com"),
            ("[Person KQR37]", "Max Whitby", "max@yard.example.com"),
        ]
        let found = people.filter { person in
            guard let find else { return true }
            return [person.0, person.1, person.2].contains { $0.localizedCaseInsensitiveContains(find) }
        }
        return [
            "readable": true, "more": false,
            "people": .array(found.map {
                ["party": "claude", "standIn": .string($0.0), "name": .string($0.1), "address": .string($0.2)]
            }),
        ]
    }

    private static func view(_ state: State) -> JSONValue {
        var view: [String: JSONValue] = [
            "verified": true, "chosen": true, "review": false, "suggestions": [], "rules": state.book.json,
            "hash": .string(state.hash), "waiting": [],
        ]
        if let signed = state.signed { view["signed"] = signed.json }
        return .object(view)
    }

    private static func isCurrent(_ value: JSONValue, _ world: DemoWorld) -> Bool {
        value["replaces"]?.string == world.access.hash
    }

    /// The gate sends the rules back beside the hash, and not the text it hashed.
    private static func prepared(_ value: JSONValue) -> DemoReply {
        guard var members = DemoConnections.prepared(target: "access-rules", payload: value).members else {
            return .refuse(400, "invalid_request")
        }
        members["payload"] = nil
        members["value"] = value
        return .ok(.object(members))
    }

    private static func open(_ value: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard isCurrent(value, world) else { return .refuse(409, "stale") }
        guard let book = value["rules"].flatMap({ AccessBook($0) }) else { return .refuse(400, "invalid_request") }
        world.access.book = book
        world.access.signed = nil
        world.activity.write("access.rules.changed", "access-rules", "owner", "you", at: Date())
        return .ok(view(world.access))
    }

    private static func close(_ value: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard isCurrent(value, world) else { return .refuse(409, "stale") }
        guard let book = value["rules"].flatMap({ AccessBook($0) }) else { return .refuse(400, "invalid_request") }
        guard !AccessComparison(from: world.access.book, to: book).opens else { return .refuse(409, "opens_access") }
        if world.access.signed == nil { world.access.signed = world.access.book }
        world.access.book = book
        world.activity.write("access.narrowed", "access-rules", "owner", "you", at: Date())
        return .ok(view(world.access))
    }
}
