import Foundation

/// The demo's connections: Gmail needs a new sign-in, Drive changed, Messages is not connected, and
/// the rest work. Signing in, allowing and syncing change them.
enum DemoConnections {
    struct State {
        var gmailWorks = false
        var driveIsAllowed = false
        var bankReads = 3
        var bankReadAt: Date

        init(now: Date) { bankReadAt = now.addingTimeInterval(-3 * 3600) }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/connector-settings") { return .ok(settings(world)) }
        if request.matches("GET", "/api/core/connectors/sync-status") { return .ok(["connectors": []]) }
        if request.matches("GET", "/api/core/connectors/health") { return .ok(["connectors": [bank(world)]]) }
        if request.matches("POST", "/api/core/connectors/simplefin/sync") {
            world.connections.bankReads += 1
            world.connections.bankReadAt = world.now
            return .ok(["status": "synced", "nextSyncAt": demoStamp(world.at(6, day: 1))])
        }
        if let reply = drive(request, &world) { return reply }
        if let reply = google(request, &world) { return reply }
        return noPassword(request)
    }

    // MARK: The settings

    private static func settings(_ world: DemoWorld) -> JSONValue {
        let state = world.connections
        var gmail = connector("gmail", in: world, minutesAgo: state.gmailWorks ? 0 : 118)
        gmail["accountEmail"] = "sam@example.com"
        gmail["credentialStored"] = true
        if !state.gmailWorks {
            gmail["enabled"] = false
            gmail["health"] = "open"
            gmail["lastError"] = "auth_failed"
        }
        var drive = connector("drive", in: world, minutesAgo: state.driveIsAllowed ? 0 : 168)
        drive["credentialStored"] = true
        if !state.driveIsAllowed {
            drive["enabled"] = false
            // The tools are the same, and one of them may do more: only the lines say so.
            drive["drift"] = ["added": [], "removed": []]
            drive["update"] = driveDifference
        }
        var bank = connector("simplefin", in: world, minutesAgo: 0)
        bank["lastSuccessAt"] = demoStamp(state.bankReadAt)
        var proton = connector("proton-mail", in: world, minutesAgo: 4)
        proton["accountEmail"] = "studio@example.com"
        let rest = [
            proton, connector("proton-calendar", in: world, minutesAgo: 4),
            connector("things", in: world, minutesAgo: 1), connector("apple-eventkit", in: world, minutesAgo: 2),
            connector("files", in: world, minutesAgo: 6),
        ]
        return [
            "connectors": .array(([gmail, drive, bank] + rest).map { .object($0) }), "asOf": demoStamp(world.now),
            "googleTargets": [
                "gmail": ["clientIdConfigured": true, "credentialStored": true],
                "drive": ["clientIdConfigured": true, "credentialStored": true],
            ],
            "messagesReader": "not_configured",
        ]
    }

    private static func connector(_ name: String, in world: DemoWorld, minutesAgo: Double) -> [String: JSONValue] {
        [
            "name": .string(name), "enabled": true, "pinnedAt": demoStamp(world.at(9, day: -40)), "scopes": [],
            "health": "healthy", "consecutiveFailures": 0,
            "lastSuccessAt": demoStamp(world.now.addingTimeInterval(-minutesAgo * 60)),
        ]
    }

    private static func bank(_ world: DemoWorld) -> JSONValue {
        [
            "name": "simplefin", "health": "healthy", "consecutiveFailures": 0,
            "requestsToday": .number(Double(world.connections.bankReads)), "requestLimit": 24,
            "nextSyncAt": demoStamp(world.at(6, day: 1)),
        ]
    }

    // MARK: Drive's new rules

    private static let driveHost: JSONValue = "www.googleapis.com"

    /// What it may do once the change is allowed, and what it was approved with.
    private static let driveRules = rules(version: 2, moving: "approval")
    private static let driveRulesBefore = rules(version: 1, moving: "forbidden")
    private static let driveHash = ApprovalChallenge.hash(of: CanonicalJSON.text(driveRules))

    /// All that differs between the two, a line each, as the gate lists it.
    private static var driveDifference: JSONValue {
        let new = ManifestFacts.of(driveRules) ?? []
        let old = ManifestFacts.of(driveRulesBefore) ?? []
        return [
            "manifestHash": .string(driveHash),
            "added": .array(new.subtracting(old).sorted().map(JSONValue.string)),
            "removed": .array(old.subtracting(new).sorted().map(JSONValue.string)),
        ]
    }

    private static func rules(version: Double, moving: String) -> JSONValue {
        [
            "name": "drive", "version": .number(version), "description": "Files in Google Drive",
            "auth": ["type": "oauth2", "scopes": ["https://www.googleapis.com/auth/drive"]],
            "egress": ["hosts": [["host": driveHost, "methods": ["GET", "PATCH"], "pathPrefixes": ["/drive/v3"]]]],
            "operations": [
                tool("drive_list_files", "read", "auto", "GET", "/drive/v3/files"),
                tool("drive_search_files", "read", "auto", "GET", "/drive/v3/files"),
                tool("drive_get_file_text", "read", "auto", "GET", "/drive/v3/files/{id}"),
                tool("file_move", "write", moving, "PATCH", "/drive/v3/files/{id}"),
            ],
        ]
    }

    private static func tool(
        _ name: String, _ effect: String, _ tier: String, _ method: String, _ path: String
    ) -> JSONValue {
        let route: JSONValue = ["method": .string(method), "host": driveHost, "pathPattern": .string(path)]
        return [
            "name": .string(name), "effect": .string(effect), "defaultTier": .string(tier),
            "reversibility": "reversible", "sensitivity": "sensitive", "untrustedOutput": true, "authScopes": [],
            "routes": [route],
        ]
    }

    private static func drive(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("POST", "/api/gate/connector-settings/drive/repin") {
            guard let shown = request.body["manifestHash"]?.string else { return .refuse(400, "invalid_request") }
            guard !world.connections.driveIsAllowed else { return .refuse(409, "unavailable") }
            guard shown == driveHash else { return .refuse(409, "stale") }
            return .ok(prepared(purpose: "manifest.pin", target: "drive", payload: driveRules))
        }
        if request.matches("POST", "/api/gate/connector-settings/drive/repin/decision") {
            world.connections.driveIsAllowed = true
            return .ok(["connector": "drive", "manifestHash": .string(driveHash)])
        }
        return nil
    }

    // MARK: Signing in

    private static func google(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        guard let target = request.body["target"]?.string.flatMap(GoogleSignIn.init(rawValue:)) else { return nil }
        if request.matches("POST", "/api/gate/admin/connectors/google/prepare") {
            let approval = prepared(target: "connector_oauth:\(target.rawValue)", payload: [
                "action": "connector.oauth.start", "client": .string(target.client), "clientId": "demo-client",
                "connector": .string(target.connector),
            ])
            return .ok(["approval": approval, "clientSecretStored": true])
        }
        if request.matches("POST", "/api/gate/admin/connectors/google/start") {
            world.connections.gmailWorks = true
            return .ok(["authorizationUrl": "https://accounts.google.com/", "flow": .string(nonce)])
        }
        return nil
    }

    private static func noPassword(_ request: DemoRequest) -> DemoReply? {
        guard request.path.count > 4 else { return nil }
        let id = request.path[4]
        if request.matches("POST", "/api/gate/admin/connectors/*/connect/prepare") {
            return .ok(prepared(
                target: "connector_enable:\(id)", payload: ["action": "connector.enable", "connector": .string(id)]))
        }
        if request.matches("POST", "/api/gate/admin/connectors/*/connect") {
            return .ok(["connectors": [["name": .string(id), "health": "healthy", "consecutiveFailures": 0]]])
        }
        return nil
    }

    // MARK: Signed changes

    static let nonce = String(repeating: "A", count: 43)

    /// A settings change as the gate prepares it, so the demo passes the same checks a real one does.
    static func prepared(purpose: String = "policy.set", target: String, payload: JSONValue) -> JSONValue {
        let text = CanonicalJSON.text(payload)
        let hash = ApprovalChallenge.hash(of: text)
        let challenge = ApprovalChallenge.control(
            purpose: purpose, target: target, id: "demo-change", payloadHash: hash, nonce: nonce)
        return [
            "id": "demo-change", "purpose": .string(purpose), "target": .string(target), "payload": .string(text),
            "payloadHash": .string(hash), "nonce": .string(nonce), "challenge": .string(challenge),
        ]
    }
}
