import CryptoKit
import Foundation

/// The iPhone as the demo's Mac knows it.
struct DemoPhone: Sendable {
    let credentialId: String
    /// What its copy is sealed to.
    let point: Data

    init?(signer: any DeviceSigner, key: any PocketKey) {
        guard let spki = (try? signer.publicKey()).flatMap(WireFormat.spki), let point = try? key.publicKey()
        else { return nil }
        credentialId = WireFormat.credentialId(spki: spki)
        self.point = point
    }

    init(credentialId: String, point: Data) {
        self.credentialId = credentialId
        self.point = point
    }
}

/// The demo's copy on this iPhone. Its Mac makes, seals and hands out real files, so the copy goes
/// through every check that one from a real Mac does. What is in them is made up.
enum DemoPocket {
    struct State {
        fileprivate var phone: DemoPhone?
        fileprivate var isOn: Bool
        /// The iPhone asked for a copy, and the demo's Mac says yes a moment later.
        fileprivate var askedAt: Date?
        fileprivate var asked: DemoPhone?
        fileprivate var generation = 1
        fileprivate var key = SymmetricKey(size: .bits256)
        fileprivate var ticket = State.secret()
        /// The sealed files by their hashes. Empty until the first one is asked for.
        fileprivate var files: [String: Data] = [:]
        fileprivate var index: JSONValue?
        fileprivate var drafts: [String: JSONValue] = [:]

        /// With no `phone` there is no copy, and none can be asked for.
        init(now: Date, phone: DemoPhone?) {
            self.phone = phone
            isOn = phone != nil
        }

        fileprivate static func secret() -> Data { SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) } }

        /// Another copy, sealed anew.
        fileprivate mutating func turnOn(for phone: DemoPhone) {
            self.phone = phone
            isOn = true
            askedAt = nil
            asked = nil
            generation += 1
            key = SymmetricKey(size: .bits256)
            ticket = State.secret()
            files = [:]
            index = nil
        }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/pocket/mine") { return .ok(mine(&world)) }
        if request.matches("POST", "/api/gate/pocket/request/prepare") { return prepare(request, world) }
        if request.matches("POST", "/api/gate/pocket/request") {
            guard let id = world.pocket.phone?.credentialId,
                  let point = request.body["publicKey"]?.string.flatMap(Base64URL.decode)
            else { return .refuse(400, "invalid_request") }
            world.pocket.asked = DemoPhone(credentialId: id, point: point)
            world.pocket.askedAt = Date()
            return .ok(mine(&world))
        }
        if request.matches("POST", "/api/gate/pocket/disable") {
            world.pocket.isOn = false
            world.pocket.askedAt = nil
            return .ok(["devices": []])
        }
        if request.matches("POST", "/api/gate/pocket/meet") {
            return .ok(["ok": true, "head": ["seq": 1, "rowHash": .string(PocketFormat.sha256(Data("demo".utf8)))]])
        }
        if request.matches("GET", "/api/core/pocket/index") {
            build(&world)
            return world.pocket.index.map(DemoReply.ok) ?? .refuse(503, "busy")
        }
        if request.matches("GET", "/api/core/pocket/blobs/*") {
            guard let file = world.pocket.files[request.path[4]] else { return .refuse(404, "not_found") }
            return DemoReply(status: 200, body: file)
        }
        if request.matches("POST", "/api/core/pocket/drafts") { return draft(request.body, &world) }
        return nil
    }

    // MARK: - Asking and allowing

    /// How long the demo's owner takes to walk to the Mac.
    private static let walk: TimeInterval = 4

    private static func mine(_ world: inout DemoWorld) -> JSONValue {
        if let asked = world.pocket.asked, let at = world.pocket.askedAt, Date().timeIntervalSince(at) > walk {
            world.pocket.turnOn(for: asked)
        }
        let isWaiting = world.pocket.askedAt != nil
        guard world.pocket.isOn, let phone = world.pocket.phone else { return ["state": isWaiting ? "waiting" : "off"] }
        let grant = DemoApprovals.canonical([
            "key": .string(Base64URL.encode(world.pocket.key.withUnsafeBytes { Data($0) })),
            "ticket": .string(Base64URL.encode(world.pocket.ticket)),
        ])
        let info = PocketFormat.grantInfo(credentialId: phone.credentialId, generation: world.pocket.generation)
        guard let sealed = try? PocketSeal.seal(Data(grant.utf8), info: info, to: phone.point) else { return ["state": "off"] }
        var fields: [String: JSONValue] = [
            "state": "on", "generation": .number(Double(world.pocket.generation)), "maxAgeDays": 30,
            "sealed": .string(Base64URL.encode(sealed)),
        ]
        if isWaiting { fields["askedAgainAt"] = demoStamp(Date()) }
        return .object(fields)
    }

    private static func prepare(_ request: DemoRequest, _ world: DemoWorld) -> DemoReply {
        guard let id = world.pocket.phone?.credentialId,
              let point = request.body["publicKey"]?.string.flatMap(Base64URL.decode)
        else { return .refuse(400, "invalid_request") }
        return .ok(DemoConnections.prepared(
            target: "pocket:\(id)",
            payload: [
                "action": "pocket.request", "credentialId": .string(id),
                "publicKeySha256": .string(PocketFormat.sha256(point)),
            ]))
    }

    // MARK: - The files

    /// What of the waiting list goes along. The rest stays out, as when the Mac has more than fits.
    private static let carried = ["demo-email", "demo-event", "demo-cancel", "demo-todo", "demo-reminder"]

    private static func build(_ world: inout DemoWorld) {
        guard world.pocket.isOn, world.pocket.index == nil, let phone = world.pocket.phone else { return }
        let made = demoStamp(world.now.addingTimeInterval(-130 * 60))
        let generation = world.pocket.generation
        let key = world.pocket.key
        var files: [String: Data] = [:]
        func seal(_ data: Data, _ kind: PocketFormat.Kind, _ name: String) throws -> JSONValue {
            let sealed = try DemoPocketFile.seal(data, key: key, aad: PocketFormat.aad(
                kind, credentialId: phone.credentialId, generation: generation, name: name))
            return keep(sealed)
        }
        func keep(_ file: Data) -> JSONValue {
            let hash = PocketFormat.sha256(file)
            files[hash] = file
            return ["sha256": .string(hash), "bytes": .number(Double(file.count))]
        }
        do {
            var parts: [JSONValue] = []
            var blobs: [JSONValue] = []
            let content = DemoPocketFile.content(world)
            for (name, items) in content.sorted(by: { $0.key < $1.key }) {
                let blob = try seal(DemoPocketFile.database(name, items), .part, name)
                let place = name.split(separator: "/").map(String.init)
                blobs.append(blob)
                parts.append([
                    "sha256": blob["sha256"] ?? "", "name": .string(name), "area": .string(place[0]),
                    "month": .string(place[1]), "items": .number(Double(items.count)),
                ])
            }
            let areas = Dictionary(grouping: content) { String($0.key.prefix { $0 != "/" }) }
            let list: JSONValue = [
                "format": 1, "generation": .number(Double(generation)), "seq": 1, "builtAt": made,
                "areas": .array(areas.sorted { $0.key < $1.key }.map { area, parts -> JSONValue in
                    let dates = parts.flatMap(\.value).compactMap(\.at).sorted()
                    return [
                        "area": .string(area), "items": .number(Double(parts.reduce(0) { $0 + $1.value.count })),
                        "from": dates.first.map(demoStamp) ?? .null, "to": dates.last.map(demoStamp) ?? .null,
                        "left": .bool(area == "email"),
                    ]
                }),
                "parts": .array(parts),
            ]
            let manifest = try seal(Data(DemoApprovals.canonical(list).utf8), .manifest, PocketFormat.manifestName)
            let letter: JSONValue = [
                "format": 1, "at": made, "items": .array(DemoApprovals.carry(carried, &world)), "onMac": 1,
            ]
            let waiting = keep(try PocketSeal.seal(
                Data(DemoApprovals.canonical(letter).utf8),
                info: PocketFormat.waitingInfo(credentialId: phone.credentialId, generation: generation),
                to: phone.point))
            world.pocket.index = [
                "format": 1, "credentialId": .string(phone.credentialId), "generation": .number(Double(generation)),
                "seq": 1, "builtAt": made, "manifest": manifest, "waiting": waiting, "parts": .array(blobs),
            ]
            world.pocket.files = files
        } catch {
            // Without its files the demo's copy says that the Mac is still making it.
            world.pocket.index = nil
        }
    }

    // MARK: - What was written on the iPhone

    /// Proposes a draft once, as core does. A new event asks for its calendar first.
    private static func draft(_ body: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard let id = body["id"]?.string, let kind = body["kind"]?.string else { return .refuse(400, "invalid_request") }
        if let known = world.pocket.drafts[id] { return .ok(known) }
        if kind == "event", body["pick"] == nil {
            return .ok([
                "id": .string(id), "status": "needs_choice", "target": "apple_calendar",
                "options": [
                    ["value": "demo-calendar-home", "label": "Home"], ["value": "demo-calendar-work", "label": "Work"],
                ],
            ])
        }
        guard let (intent, title) = proposal(kind, body, world) else {
            return .ok(["id": .string(id), "status": "refused", "reason": "not_found"])
        }
        let intentId = "demo-written-\(world.pocket.drafts.count + 1)"
        world.approvals.waiting.append(DemoApprovals.Proposal(
            id: intentId, kind: intent["kind"]?.string ?? "", payload: DemoApprovals.canonical(intent), createdAt: Date(),
            title: title))
        let result: JSONValue = [
            "id": .string(id), "status": "proposed", "intentId": .string(intentId), "tier": "approval",
            "state": "pending",
        ]
        world.pocket.drafts[id] = result
        return .ok(result)
    }

    private static func proposal(_ kind: String, _ body: JSONValue, _ world: DemoWorld) -> (JSONValue, String?)? {
        func taken(_ keys: [String]) -> [String: JSONValue] { (body.members ?? [:]).filter { keys.contains($0.key) } }
        switch kind {
        case "reply":
            let rows = DemoPocketFile.content(world).values.flatMap { $0 }
            guard let row = rows.first(where: { $0.ref == body["ref"]?.string }), let text = body["body"] else { return nil }
            if body["area"]?.string == "texts" {
                return (["kind": "messages.send", "args": [
                    "to": .string(row.who ?? ""), "service": "iMessage", "text": text,
                    "conversation": .string(row.thread ?? ""),
                ]], nil)
            }
            let subject = row.title ?? ""
            return (["kind": "email.send", "connector": "gmail", "from": "sam@example.com", "args": [
                "to": [.string(row.address ?? "")], "body": text,
                "subject": .string(subject.hasPrefix("Re: ") ? subject : "Re: \(subject)"),
            ]], nil)
        case "email":
            return (["kind": "email.send", "connector": "gmail", "from": "sam@example.com",
                     "args": .object(taken(["to", "cc", "subject", "body"]))], nil)
        case "todo":
            return (["kind": "things.add_todo", "args": .object(taken(["title", "notes", "when", "deadline"]))],
                    body["title"]?.string)
        case "event":
            var args = taken(["title", "start", "end", "allDay", "location", "notes"])
            args["calendarId"] = body["pick"]
            return (["kind": "apple.event_create", "args": .object(args)], body["title"]?.string)
        default: return nil
        }
    }
}
