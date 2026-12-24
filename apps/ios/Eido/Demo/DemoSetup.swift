import Foundation

/// The demo's setup and health: most of eido is set up, alerts need two more steps, and what the
/// connections card shows as broken is a problem here too. Steps, settings and repairs change it.
enum DemoSetup {
    struct Step {
        let id: String
        let title: String
        var tip: String?
        var opens: [JSONValue] = []
        let action: JSONValue
        /// Nothing in the demo can prove it, so the person says when it is done.
        var ticks = true
        var isOptional = false
        var state = "todo"
    }

    struct Feature {
        let id: String
        let title: String
        let group: String
        var isNeeded = false
        let tip: String
        var steps: [Step]
    }

    struct State {
        var features = DemoSetup.features
        var hasOldVersions = true
        var repaired: [(says: String, at: Date)]
        /// Until when a Face ID match counts for a setting.
        var confirmedUntil = Date.distantPast

        init(now: Date) {
            repaired = [("Started the AI model again.", now.addingTimeInterval(-26 * 3600))]
        }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/setup") { return .ok(page(world)) }
        if request.matches("POST", "/api/gate/setup/records") {
            guard let step = request.body["step"]?.string, let state = request.body["state"]?.string else {
                return .refuse(400, "invalid_request")
            }
            change(&world) { "\($0)/\($1.id)" == step ? state : nil }
            return .ok(page(world))
        }
        if request.matches("POST", "/api/gate/setup/settings") {
            guard Date() < world.setup.confirmedUntil else { return .refuse(403, "step_up_required") }
            let keys = Set((request.body["set"]?.items ?? []).compactMap { $0["key"]?.string })
            change(&world) { _, step in
                let own = (step.action["settings"]?.items ?? []).compactMap { $0["key"]?.string }
                return keys.isDisjoint(with: own) ? nil : "done"
            }
            return .ok(page(world))
        }
        if request.matches("POST", "/api/gate/setup/repairs") {
            world.setup.hasOldVersions = false
            world.setup.repaired.insert(("Removed old versions of eido.", Date()), at: 0)
            return .ok(page(world))
        }
        return faceID(request, &world) ?? health(request, world)
    }

    /// Runs `state` over every step, with the id of its feature, and keeps what it gives.
    private static func change(_ world: inout DemoWorld, _ state: (String, Step) -> String?) {
        for feature in world.setup.features.indices {
            let id = world.setup.features[feature].id
            for step in world.setup.features[feature].steps.indices {
                if let new = state(id, world.setup.features[feature].steps[step]) {
                    world.setup.features[feature].steps[step].state = new
                }
            }
        }
    }

    private static func faceID(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("POST", "/api/gate/auth/step-up/options") {
            return .ok([
                "challenge": .string(DemoConnections.nonce), "rpId": .string(DemoServer.origin.rpId),
                "expiresAt": demoStamp(Date().addingTimeInterval(300)),
            ])
        }
        if request.matches("POST", "/api/gate/auth/step-up") {
            world.setup.confirmedUntil = Date().addingTimeInterval(300)
            return .ok(["expiresAt": demoStamp(world.setup.confirmedUntil)])
        }
        return nil
    }

    private static func health(_ request: DemoRequest, _ world: DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/admin/stack") || request.matches("POST", "/api/gate/admin/stack/restart") {
            let parts: [JSONValue] = ["gate", "web", "core", "llama"].map { (name: String) -> JSONValue in
                ["name": .string(name), "state": "running", "controllable": .bool(name == "core" || name == "llama")]
            }
            return .ok(["supervisor": "available", "jobs": ["processes": .array(parts), "tasks": []]])
        }
        if request.matches("POST", "/api/gate/admin/stack/stop") { return .refuse(503, "busy") }
        if request.matches("GET", "/api/gate/backup/status") {
            return .ok(["status": "fresh", "lastSuccess": demoStamp(world.now.addingTimeInterval(-9 * 3600))])
        }
        return nil
    }

    // MARK: The page

    private static func page(_ world: DemoWorld) -> JSONValue {
        let features = world.setup.features
        let left = features.flatMap { (feature: Feature) -> [String] in
            guard feature.isNeeded || standing(feature) == "part" else { return [] }
            return feature.steps.filter { $0.state == "todo" && !$0.isOptional }.map { "\(feature.id)/\($0.id)" }
        }
        let repaired: [JSONValue] = world.setup.repaired.map { ["says": .string($0.says), "at": demoStamp($0.at)] }
        return [
            "mac": "answering", "features": .array(features.map(featureView)), "problems": .array(problems(world)),
            "forYou": .array(left.map { .string($0) }), "repaired": .array(repaired),
        ]
    }

    private static func standing(_ feature: Feature) -> String {
        let must = feature.steps.filter { !$0.isOptional }
        let counted = must.isEmpty ? feature.steps : must
        guard counted.contains(where: { $0.state == "done" }) else { return "off" }
        return counted.contains { $0.state == "todo" } ? "part" : "on"
    }

    private static func featureView(_ feature: Feature) -> JSONValue {
        [
            "id": .string(feature.id), "title": .string(feature.title), "group": .string(feature.group),
            "needed": .bool(feature.isNeeded), "tip": .string(feature.tip), "state": .string(standing(feature)),
            "steps": .array(feature.steps.map(stepView)),
        ]
    }

    private static func stepView(_ step: Step) -> JSONValue {
        var view: [String: JSONValue] = [
            "id": .string(step.id), "version": 1, "title": .string(step.title), "state": .string(step.state),
            "optional": .bool(step.isOptional), "action": step.action, "ticks": .bool(step.ticks),
        ]
        if let tip = step.tip { view["tip"] = .string(tip) }
        if !step.opens.isEmpty { view["opens"] = .array(step.opens) }
        return .object(view)
    }

    private static func problems(_ world: DemoWorld) -> [JSONValue] {
        var found: [JSONValue] = []
        if !world.connections.gmailWorks {
            found.append(problem(
                "gmail.connection", "refused", "Gmail", "warn", says: "Google ended eido's sign-in.",
                means: "No new Gmail reaches eido.", fix: connection("Sign in again", "gmail")))
        }
        if !world.connections.driveIsAllowed {
            found.append(problem(
                "google-drive.connection", "changed", "Google Drive", "warn",
                says: "What eido may do with Google Drive has changed, so eido turned it off.",
                means: "No new files reach eido. You decide whether the change is fine.",
                fix: connection("Review the change", "drive")))
        }
        if world.update.offer != nil {
            found.append(problem(
                "updates.version", "available", "Updates", "note", says: "A newer eido is ready to install.",
                fix: ["kind": "open", "label": "See what's new", "thing": "update"]))
        }
        if world.setup.hasOldVersions {
            found.append(problem(
                "mac.disk", "low", "This Mac", "note", says: "There are 11 GB left on the disk.",
                means: "eido needs 6 GB for a moment when it updates.",
                fix: ["kind": "repair", "label": "Remove old versions of eido", "repair": "clean-old-versions"]))
        }
        return found
    }

    private static func problem(
        _ check: String, _ code: String, _ title: String, _ level: String, says: String, means: String? = nil,
        fix: JSONValue
    ) -> JSONValue {
        var problem: [String: JSONValue] = [
            "check": .string(check), "code": .string(code), "feature": .string(String(check.prefix(while: { $0 != "." }))),
            "title": .string(title), "level": .string(level), "says": .string(says), "fix": fix,
        ]
        if let means { problem["means"] = .string(means) }
        return .object(problem)
    }

    private static func connection(_ label: String, _ name: String) -> JSONValue {
        let params: JSONValue = [["name": "connector", "value": .string(name)]]
        return ["kind": "open", "label": .string(label), "thing": "connections", "params": params]
    }

    // MARK: The steps

    // Each on its own, so the compiler reads them one at a time.
    private static let features = [mac, alerts, gmail, things, backup, messages, claude, updates]

    private static let mac = Feature(
        id: "mac", title: "This Mac", group: "start", isNeeded: true,
        tip: "eido runs on your Mac and nowhere else. It works while the Mac is on.",
        steps: [Step(
            id: "login", title: "Start eido when you log in",
            action: ["kind": "terminal", "label": "Start eido at login", "command": "pnpm stack:install"], state: "done")])

    private static let alerts = Feature(
        id: "alerts", title: "Alerts", group: "start",
        tip: "An alert says that something waits for you, never what it is about.",
        steps: [
            Step(
                id: "device", title: "Allow alerts on this iPhone",
                opens: ["Apple carries the alerts. They say that something waits, never what."],
                action: ["kind": "open", "label": "Look and alerts", "thing": "look"], state: "done"),
            Step(
                id: "sender", title: "Say whom to write to about alerts",
                tip: "Browsers want an address they can reach if something goes wrong with the alerts.",
                opens: ["The company that makes your browser sees this address."],
                action: ["kind": "setting", "label": "Save", "settings": [[
                    "key": "EIDO_PUSH_VAPID_SUBJECT", "ask": "Your email, with mailto: in front",
                    "hint": "mailto:sam@example.com",
                ]]],
                ticks: false),
            Step(
                id: "background", title: "Let eido run in the background",
                action: [
                    "kind": "mac", "label": "Turn it on", "pane": "login-items",
                    "where": "eido, under Allow in the Background",
                ]),
        ])

    private static let gmail = Feature(
        id: "gmail", title: "Gmail", group: "mail",
        tip: "eido reads your mail on the Mac. It sends only what you approve.",
        steps: [Step(
            id: "sign-in", title: "Sign in to Gmail", opens: ["eido can read your mail."],
            action: connection("Sign in", "gmail"), state: "done")])

    private static let things = Feature(
        id: "things", title: "Things", group: "todos", tip: "eido adds and changes to-dos in Things on your Mac.",
        steps: [Step(
            id: "connect", title: "Connect Things", action: connection("Connect", "things"), state: "done")])

    private static let backup = Feature(
        id: "backup", title: "Backup", group: "safety",
        tip: "Every night eido copies what it knows to a drive of yours, encrypted.",
        steps: [Step(
            id: "nightly", title: "Back up every night",
            action: ["kind": "terminal", "label": "Install restic", "command": "brew install restic"], state: "done")])

    private static let messages = Feature(
        id: "messages", title: "Texts", group: "texts",
        tip: "eido reads only the conversations you pick, and never the rest.",
        steps: [
            Step(
                id: "reader", title: "Install the reader",
                action: ["kind": "terminal", "label": "Install it", "command": "pnpm stack:reader install"]),
            Step(
                id: "allow", title: "Let the reader open your texts",
                opens: ["The reader can open every text on this Mac. It passes on only the conversations you pick."],
                action: [
                    "kind": "mac", "label": "Turn on the reader", "pane": "full-disk-access", "where": "Eido Messages Reader",
                ]),
            Step(
                id: "pick", title: "Pick the conversations", opens: ["eido can read the conversations you pick."],
                action: ["kind": "open", "label": "Pick conversations", "thing": "messages"]),
        ])

    private static let claude = Feature(
        id: "claude", title: "Claude", group: "ai",
        tip: "Claude can use eido from your phone or computer. It sees only what you turn on.",
        steps: [
            Step(
                id: "relay", title: "Install the relay on this Mac",
                opens: ["The relay has an address on the open internet. Nobody gets past it without your passphrase."],
                action: ["kind": "link", "label": "Open the relay's guide", "url": "https://github.com/mgwedd/mac-mcp-relay"]),
            Step(
                id: "point", title: "Tell eido to use the relay",
                action: ["kind": "setting", "label": "Use the relay", "settings": [[
                    "key": "EIDO_ASSISTANT_RELAY_URL", "value": "http://127.0.0.1:23917",
                ]]],
                ticks: false),
        ])

    private static let updates = Feature(
        id: "updates", title: "Updates", group: "start",
        tip: "Nothing is installed until you approve it. If a new version does not start, eido goes back to the one you had.",
        steps: [Step(
            id: "look-daily", title: "Look for updates once a day",
            tip: "The question goes to eido's own page on GitHub. It carries nothing about you or this Mac.",
            opens: ["GitHub sees your internet address once a day, as it would for any visitor."],
            action: ["kind": "setting", "label": "Turn on", "settings": [["key": "EIDO_UPDATE_CHECK", "value": "1"]]],
            ticks: false, isOptional: true)])
}
