import Foundation

/// The demo's owner, devices, health and recovery. Edits are kept for as long as the demo is open.
enum DemoSettings {
    struct State {
        var profile: [String: JSONValue]
        var businesses: [[String: JSONValue]]
        /// The business of each account, by `connector accountRef`.
        var owners: [String: String]
        var standard: String?
        var keys: [[String: JSONValue]]
        var isRecovering = true
        let recoveryStartedAt: Date

        init(now: Date) {
            func daysAgo(_ days: Double) -> JSONValue { demoStamp(now.addingTimeInterval(-days * 86_400)) }
            profile = [
                "displayName": "Sam", "timezone": .string(TimeZone.current.identifier), "signature": "Sam",
                "addresses": [["address": "sam@example.com", "label": ""], ["address": "studio@example.com", "label": ""]],
                "updatedAt": daysAgo(30),
            ]
            businesses = [
                ["id": .string(DemoSettings.me), "kind": "personal", "name": "Sam", "tag": "Sam", "createdAt": daysAgo(90)],
                ["id": .string(DemoSettings.studio), "kind": "company", "name": "The studio", "tag": "Studio",
                 "createdAt": daysAgo(80)],
            ]
            owners = ["gmail sam@example.com": DemoSettings.me, "proton-mail studio@example.com": DemoSettings.studio]
            standard = DemoSettings.me
            func key(_ digit: String, kind: String, days: Double, current: Bool) -> [String: JSONValue] {
                [
                    "fingerprint": .string(String(repeating: digit, count: 32)), "createdAt": daysAgo(days),
                    "revokedAt": .null, "current": .bool(current), "kind": .string(kind),
                ]
            }
            keys = [
                key("4c", kind: "passkey", days: 90, current: false), key("7e", kind: "device", days: 12, current: true),
                key("b1", kind: "device", days: 60, current: false),
            ]
            recoveryStartedAt = now.addingTimeInterval(-3 * 3600)
        }
    }

    private static let me = "00000000-0000-4000-8000-000000000001"
    private static let studio = "00000000-0000-4000-8000-000000000002"

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if let reply = you(request, &world) { return reply }
        if let reply = businesses(request, &world) { return reply }
        if let reply = devices(request, &world) { return reply }
        if let reply = health(request, world) { return reply }
        return recovery(request, &world)
    }

    // MARK: The owner

    private static func you(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/profile") { return .ok(["profile": .object(world.settings.profile)]) }
        if request.matches("PATCH", "/api/core/profile") {
            world.settings.profile.merge(request.body.members ?? [:]) { _, new in new }
            return .ok(.object(world.settings.profile))
        }
        if request.matches("GET", "/api/core/connectors/send-from") { return .ok(["address": "studio@example.com"]) }
        if request.matches("GET", "/api/core/connectors/accounts") {
            return .ok(["accounts": [
                ["connector": "gmail", "accountRef": "sam@example.com", "label": "Gmail"],
                ["connector": "proton-mail", "accountRef": "studio@example.com", "label": "Proton Mail"],
            ]])
        }
        return nil
    }

    private static func businesses(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/entities") {
            return .ok(["entities": .array(world.settings.businesses.map { .object($0) })])
        }
        if request.matches("POST", "/api/core/entities") {
            var made = request.body.members ?? [:]
            made["id"] = .string(UUID().uuidString.lowercased())
            made["createdAt"] = demoStamp(world.now)
            world.settings.businesses.append(made)
            return .ok(.object(made))
        }
        if request.path.count == 4, request.path.starts(with: ["api", "core", "entities"]) {
            return business(request.path[3], request, &world)
        }
        if request.matches("GET", "/api/core/default-entity") { return .ok(["entityId": optional(world.settings.standard)]) }
        if request.matches("PUT", "/api/core/default-entity") {
            world.settings.standard = request.body["entityId"]?.string
            return .ok(["entityId": optional(world.settings.standard)])
        }
        return assignments(request, &world)
    }

    private static func business(_ id: String, _ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        guard let index = world.settings.businesses.firstIndex(where: { $0["id"]?.string == id }) else {
            return .refuse(404, "not_found")
        }
        if request.method == "PATCH" {
            world.settings.businesses[index].merge(request.body.members ?? [:]) { _, new in new }
            return .ok(.object(world.settings.businesses[index]))
        }
        guard request.method == "DELETE" else { return nil }
        var uses: [JSONValue] = []
        if world.settings.owners.values.contains(id) { uses.append("entity_assignments") }
        if world.settings.standard == id { uses.append("default_entity") }
        guard uses.isEmpty else {
            let error: JSONValue = ["error": ["code": "entity_in_use", "message": "In use.", "referencedBy": .array(uses)]]
            return DemoReply(status: 409, body: DemoReply.ok(error).body)
        }
        world.settings.businesses.remove(at: index)
        return DemoReply(status: 204, body: Data())
    }

    private static func assignments(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/entity-assignments") {
            let rows: [JSONValue] = world.settings.owners.map { account, business in
                let parts = account.split(separator: " ").map(String.init)
                return [
                    "connector": .string(parts.first ?? ""), "accountRef": .string(parts.last ?? ""),
                    "entityId": .string(business),
                ]
            }
            return .ok(["assignments": .array(rows)])
        }
        if request.matches("PUT", "/api/core/entity-assignments"), let connector = request.body["connector"]?.string,
           let account = request.body["accountRef"]?.string {
            world.settings.owners["\(connector) \(account)"] = request.body["entityId"]?.string
            return .ok(request.body)
        }
        if request.matches("DELETE", "/api/core/entity-assignments") {
            world.settings.owners["\(request.query["connector"] ?? "") \(request.query["accountRef"] ?? "")"] = nil
            return DemoReply(status: 204, body: Data())
        }
        return nil
    }

    private static func optional(_ text: String?) -> JSONValue { text.map { .string($0) } ?? .null }

    // MARK: Devices and alerts

    private static func devices(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/passkeys") { return .ok(keyList(world)) }
        if request.matches("POST", "/api/gate/passkeys/revoke/prepare") {
            return .ok(DemoConnections.prepared(target: "credential", payload: [
                "action": "passkey.revoke", "fingerprint": request.body["fingerprint"] ?? .null,
            ]))
        }
        if request.matches("POST", "/api/gate/passkeys/revoke") {
            for index in world.settings.keys.indices
            where world.settings.keys[index]["fingerprint"] == request.body["fingerprint"] {
                world.settings.keys[index]["revokedAt"] = demoStamp(world.now)
            }
            return .ok(keyList(world))
        }
        if request.matches("POST", "/api/gate/admin/enrolment-codes/prepare") {
            return .ok(DemoConnections.prepared(target: "enrolment_code", payload: ["action": "enrolment_code.issue"]))
        }
        if request.matches("POST", "/api/gate/admin/enrolment-codes") {
            return .ok(["code": "DEM0-DEM0-DEM0-DEM0", "expiresAt": demoStamp(Date().addingTimeInterval(600))])
        }
        // What a Mac that can send alerts answers to a registration without a token.
        if request.matches("POST", "/api/gate/push/apns") { return .refuse(400, "invalid_request") }
        return nil
    }

    private static func keyList(_ world: DemoWorld) -> JSONValue {
        ["passkeys": .array(world.settings.keys.map { .object($0) })]
    }

    // MARK: Health

    private static func health(_ request: DemoRequest, _ world: DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/admin/stack") {
            let parts: [JSONValue] = ["gate", "web", "core", "llama"].map { (name: String) -> JSONValue in
                ["name": .string(name), "state": "running", "controllable": .bool(name == "core" || name == "llama")]
            }
            return .ok(["supervisor": "available", "jobs": ["processes": .array(parts), "tasks": []]])
        }
        if request.matches("GET", "/api/gate/admin/doctor") {
            let passed: [JSONValue] = ["node", "dependencies", "tailscale", "keychain", "vault", "llama-health", "disk"]
                .map { (id: String) -> JSONValue in ["id": .string(id), "status": "ok", "summary": "Fine"] }
            return .ok(["checks": .array(passed)])
        }
        if request.matches("GET", "/api/gate/backup/status") {
            return .ok(["status": "fresh", "lastSuccess": demoStamp(world.now.addingTimeInterval(-9 * 3600))])
        }
        if request.matches("GET", "/api/gate/audit/chain") { return .ok(["ok": true, "rows": 4213]) }
        return nil
    }

    // MARK: Recovery

    private static func recovery(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/passkey/status") {
            var status: [String: JSONValue] = [
                "enrolled": true, "revoked": false, "sessionExpiresAt": demoStamp(world.now.addingTimeInterval(12 * 3600)),
            ]
            if world.settings.isRecovering {
                let start = world.settings.recoveryStartedAt
                status["recovery"] = [
                    "startedAt": demoStamp(start), "maturesAt": demoStamp(start.addingTimeInterval(86_400)),
                    "expiresAt": demoStamp(start.addingTimeInterval(2 * 86_400)),
                ]
            }
            return .ok(.object(status))
        }
        if request.matches("POST", "/api/gate/passkey/recover/cancel/prepare") {
            guard world.settings.isRecovering else { return .refuse(404, "not_found") }
            return .ok(DemoConnections.prepared(
                target: "recovery_key", payload: ["action": "recovery.cancel", "recoveryId": "demo-recovery"]))
        }
        if request.matches("POST", "/api/gate/passkey/recover/cancel") {
            world.settings.isRecovering = false
            return .ok(["recoveryKey": .string(Array(repeating: "DEM0", count: 8).joined(separator: "-"))])
        }
        return nil
    }
}
