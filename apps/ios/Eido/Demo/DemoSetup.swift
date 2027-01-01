import Foundation

/// The demo's setup and health: eido is set up, an update asks for one more look, alerts are half
/// done, and what the connections card shows as broken is a problem here too. Steps, settings and
/// repairs change it. Titles, words and actions are the Mac's own (`packages/schemas/src/setup/features`).
enum DemoSetup {
    struct Step {
        let id: String
        let title: String
        var how: String?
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
        var isThingsBehind = true
        var repaired: [(says: String, at: Date)]
        /// Until when a Face ID match counts for a setting or a repair.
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
            guard Date() < world.setup.confirmedUntil else { return .refuse(403, "step_up_required") }
            guard request.body["repair"]?.string == "restart-core" else { return .refuse(400, "invalid_request") }
            if world.setup.isThingsBehind {
                world.setup.repaired.append(("Restarted the part that reads your mail and files.", Date()))
            }
            world.setup.isThingsBehind = false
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
            guard feature.isNeeded else { return [] }
            return feature.steps.filter { $0.state == "todo" && !$0.isOptional }.map { "\(feature.id)/\($0.id)" }
        }
        let repaired: [JSONValue] = world.setup.repaired.map { ["says": .string($0.says), "at": demoStamp($0.at)] }
        return [
            "mac": "answering", "features": .array(features.map(featureView)), "problems": .array(problems(world)),
            "settled": true,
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
        if let how = step.how { view["how"] = .string(how) }
        if let tip = step.tip { view["tip"] = .string(tip) }
        if !step.opens.isEmpty { view["opens"] = .array(step.opens) }
        return .object(view)
    }

    private static func problems(_ world: DemoWorld) -> [JSONValue] {
        var found: [JSONValue] = []
        if !world.connections.gmailWorks {
            found.append(problem(
                "gmail.connection", "refused", "Gmail", "warn", says: "Google ended eido's sign-in.",
                means: "No new Gmail reaches eido. It happens after a password change, or every week while the Google project is in testing.",
                fix: connection("Sign in with Google", "gmail")))
        }
        if !world.connections.driveIsAllowed {
            found.append(problem(
                "google-drive.connection", "changed", "Google Drive", "warn",
                says: "What eido may do with Google Drive has changed, so eido turned it off.",
                means: "New and changed files in Google Drive do not reach eido. You decide whether the change is fine.",
                fix: connection("Review the change", "drive")))
        }
        if world.setup.isThingsBehind {
            found.append(problem(
                "things.sync", "failing", "Things", "warn",
                says: "eido reaches Things, but cannot take in what it finds there.",
                means: "Your newest to-dos are missing from eido.",
                fix: ["kind": "repair", "label": "Restart the reader", "repair": "restart-core"]))
        }
        if world.update.offer != nil {
            found.append(problem(
                "updates.version", "available", "Updates", "note", says: "A newer eido is ready to install.",
                fix: ["kind": "open", "label": "See what's new", "thing": "update"]))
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
    private static let features = [
        access, mac, passkeys, alerts, updates, model, profile, gmail, things, messages, claude, backup,
    ]

    private static func command(_ label: String, _ command: String) -> JSONValue {
        ["kind": "terminal", "label": .string(label), "command": .string(command)]
    }

    private static func card(_ label: String, _ thing: String) -> JSONValue {
        ["kind": "open", "label": .string(label), "thing": .string(thing)]
    }

    private static let access = Feature(
        id: "access", title: "Who gets what", group: "safety", isNeeded: true,
        tip: "One set of rules says what Claude can see of your mail, calendar, to-dos and the rest, and what may change without asking you.",
        steps: [Step(id: "defaults", title: "Choose who gets what", action: card("Look at the list", "access"), state: "done")])

    private static let mac = Feature(
        id: "mac", title: "This Mac", group: "start", isNeeded: true,
        tip: "eido runs on this Mac and keeps everything it knows here. The Mac has to be awake for eido to work.",
        steps: [
            Step(
                id: "file-vault", title: "Turn on FileVault",
                action: ["kind": "mac", "label": "Open FileVault settings", "pane": "filevault", "where": "FileVault"],
                state: "done"),
            Step(
                id: "start-at-login", title: "Start eido when you log in",
                action: command("Start eido at login", "pnpm stack:install"), state: "done"),
        ])

    private static let passkeys = Feature(
        id: "passkeys", title: "Passkeys and recovery", group: "safety", isNeeded: true,
        tip: "Your passkey is how eido knows an approval came from you. It stays on your device, and eido never sees your face or fingerprint.",
        steps: [
            Step(
                id: "first", title: "Make your passkey",
                action: command("Get a code for your phone", "pnpm stack:gate enrol-code"), state: "done"),
            Step(
                id: "second", title: "Add a second device", tip: "If you lose one, the other still opens eido at once.",
                opens: ["The second device can approve everything the first one can."],
                action: card("Add a device", "devices"), isOptional: true, state: "done"),
        ])

    private static let alerts = Feature(
        id: "alerts", title: "Alerts", group: "start",
        tip: "An alert says that something waits for you, never what it is about.",
        steps: [
            Step(
                id: "contact", title: "Give eido a contact address for alerts",
                tip: "Apple and Google ask for one, to reach whoever sends the alerts if something goes wrong.",
                opens: ["The company that carries your phone's alerts sees this address."],
                action: ["kind": "setting", "label": "Save", "settings": [[
                    "key": "EIDO_PUSH_VAPID_SUBJECT", "ask": "Your email address", "hint": "mailto:you@example.com",
                ]]],
                ticks: false),
            Step(
                id: "device", title: "Turn on alerts on your phone",
                how: "On an iPhone, add eido to the Home Screen first and open it from there.",
                action: card("Turn on alerts here", "devices"), state: "done"),
        ])

    private static let updates = Feature(
        id: "updates", title: "Updates", group: "start",
        tip: "Nothing is installed until you approve it with your passkey. If a new version does not start, eido goes back to the one you had.",
        steps: [Step(
            id: "look-daily", title: "Look for updates once a day",
            tip: "The question goes to eido's own page on GitHub. It carries nothing about you or this Mac.",
            opens: ["GitHub sees your internet address once a day, as it would for any visitor."],
            action: ["kind": "setting", "label": "Turn on", "settings": [["key": "EIDO_UPDATE_CHECK", "value": "1"]]],
            ticks: false, isOptional: true)])

    private static let model = Feature(
        id: "model", title: "AI on this Mac", group: "ai", isNeeded: true,
        tip: "The model runs on the Mac itself, so what it reads stays here. Without a model eido still collects, but answers nothing.",
        steps: [
            Step(id: "download", title: "Download a model", action: card("Choose a model", "model"), state: "done"),
            Step(
                id: "keep-running", title: "Keep the model running",
                action: command("Set it up on the Mac", "pnpm --filter @eido/infra llama install"), state: "done"),
            Step(
                id: "smaller", title: "Choose the smaller model or keep yours",
                tip: "eido now suggests a model of 5 GB instead of 14 GB, which leaves more memory for the rest. Nobody has measured yet how its answers compare. Yours keeps running unless you switch.",
                action: card("Choose a model", "model")),
        ])

    private static let profile = Feature(
        id: "profile", title: "Who you are", group: "start", isNeeded: true,
        tip: "eido files everything it reads under a person or a company, so your own accounts and those of a business stay apart.",
        steps: [Step(
            id: "who", title: "Tell eido who you are", tip: "Add yourself, and any company you look after.",
            action: card("Open About you", "you"), state: "done")])

    private static let gmail = Feature(
        id: "gmail", title: "Gmail", group: "mail",
        tip: "eido signs in to Gmail through a Google project of your own, so no other company is in between.",
        steps: [
            Step(
                id: "google-project", title: "Make a Google project for eido",
                action: [
                    "kind": "link", "label": "Open Google Cloud",
                    "url": "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
                ],
                state: "done"),
            Step(
                id: "client", title: "Give eido the client ID from Google",
                action: ["kind": "setting", "label": "Save", "settings": [[
                    "key": "EIDO_GOOGLE_CLIENT_ID", "ask": "Client ID from Google", "hint": "ends in apps.googleusercontent.com",
                ]]],
                state: "done"),
            Step(
                id: "read", title: "Sign in to read your Gmail", opens: ["eido can read all your Gmail, on this Mac."],
                action: connection("Sign in with Google", "gmail"), state: "done"),
            Step(
                id: "write", title: "Sign in to draft, send and archive",
                opens: ["eido can draft, label and archive in your Gmail by itself. It sends or deletes only when you approve it, or by the rules you signed."],
                action: connection("Sign in with Google", "gmail"), state: "done"),
        ])

    private static let things = Feature(
        id: "things", title: "Things", group: "todos",
        tip: "eido asks the Things app on this Mac, so Things has to be open there.",
        steps: [Step(
            id: "connect", title: "Connect Things", action: connection("Connect Things", "things"), state: "done")])

    private static let messages = Feature(
        id: "messages", title: "Messages", group: "texts",
        tip: "eido reads only the people you choose, shows who waits for you and drafts replies. Your texts stay on this Mac unless your own rules open them.",
        steps: [
            Step(
                id: "reader", title: "Install the Messages reader",
                tip: "It is part of eido and is built on this Mac. The command opens the next setting and waits for you.",
                action: command("Install the reader", "pnpm install:messages-reader")),
            Step(
                id: "access", title: "Give the reader Full Disk Access",
                tip: "macOS keeps your texts behind this setting. Only the reader gets it, not the rest of eido, and a new reader needs it again.",
                opens: ["macOS lets the reader open every file on this Mac. It opens only your Messages history."],
                action: [
                    "kind": "mac", "label": "Open Full Disk Access", "pane": "full-disk-access", "where": "eido-messages-reader",
                ]),
            Step(
                id: "conversations", title: "Choose whose texts eido reads",
                tip: "Pick people one by one, or everyone you have written to.",
                opens: [
                    "eido can read everything in the conversations you choose, older texts too.",
                    "It can send a text there only when you approve that text.",
                ],
                action: card("Choose people", "messages")),
        ])

    private static let claude = Feature(
        id: "claude", title: "Claude", group: "ai",
        tip: "Claude can use eido from your phone or computer. It sees only what you turn on, and each thing it asks for is in your activity.",
        steps: [
            Step(
                id: "relay", title: "Install the relay on this Mac",
                tip: "The relay is a small program that passes Claude's questions to eido. Put it in a folder beside eido's.",
                opens: ["The relay has an address on the open internet. Nobody gets past it without your passphrase."],
                action: ["kind": "link", "label": "Open the relay's guide", "url": "https://github.com/mgwedd/mac-mcp-relay"]),
            Step(
                id: "point", title: "Tell eido to use the relay",
                action: ["kind": "setting", "label": "Use the relay", "settings": [[
                    "key": "EIDO_ASSISTANT_RELAY_URL", "value": "http://127.0.0.1:23917",
                ]]],
                ticks: false),
            Step(
                id: "link", title: "Link eido to the relay",
                how: "The command prints a code for the relay. The guide says where the relay takes it.",
                action: command("Make a new link", "pnpm stack:gate assistant-link")),
        ])

    private static let backup = Feature(
        id: "backup", title: "Backup", group: "safety",
        tip: "Every night eido copies what it knows to a drive of yours, encrypted. Passwords and sign-ins are not in it: you sign in again after a restore.",
        steps: [Step(
            id: "tool", title: "Install the backup program",
            action: command("Install restic", "brew install restic"), state: "done")])
}
