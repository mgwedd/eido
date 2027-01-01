import Foundation
import Testing

@testable import Eido

struct SetupPageTests {
    private func action(_ text: String) throws -> SetupAction {
        try JSONDecoder().decode(SetupAction.self, from: Data(text.utf8))
    }

    @Test("a step is read with all that has to be shown beside its button")
    func step() throws {
        let page = try SetupAnswers.decoded(#"""
            {"mac":"answering","problems":[],"forYou":["claude/link"],"repaired":[],"features":[{"id":"claude","title":"Claude",
            "group":"ai","needed":false,"tip":"It sees what you turn on.","state":"part","next":"link","steps":[{"id":"link",
            "version":3,"title":"Link the two","state":"changed","tip":"Once.","opens":["Claude can ask eido.","Its maker sees it."],
            "changed":"It can do more now.","optional":false,"action":{"kind":"repair","label":"Start it","repair":"start-core"},
            "ticks":true}]}]}
            """#)
        let at = try #require(page.step("claude/link"))
        #expect(at.step.state == .changed)
        #expect(at.step.version == 3)
        #expect(at.step.opens == ["Claude can ask eido.", "Its maker sees it."])
        #expect(at.step.changed == "It can do more now.")
        #expect(at.step.action == .repair(label: "Start it", name: "start-core"))
        #expect(page.forPerson.map(\.key) == ["claude/link"])
    }

    @Test("every kind of action is read, and one from a newer eido keeps its label")
    func actions() throws {
        #expect(try action(#"{"kind":"open","label":"Sign in","thing":"connections","params":[{"name":"connector","value":"gmail"}]}"#)
            == .open(label: "Sign in", thing: "connections", params: ["connector": "gmail"]))
        #expect(try action(#"{"kind":"open","label":"See","thing":"update"}"#) == .open(label: "See", thing: "update", params: [:]))
        #expect(try action(#"{"kind":"terminal","label":"Run","command":"brew install restic"}"#)
            == .terminal(label: "Run", command: "brew install restic"))
        #expect(try action(#"{"kind":"mac","label":"Allow","pane":"automation","where":"Things, under node"}"#)
            == .mac(label: "Allow", pane: "automation", place: "Things, under node"))
        #expect(try action(#"{"kind":"link","label":"Guide","url":"https://github.com/x"}"#)
            == .link(label: "Guide", address: "https://github.com/x"))
        #expect(try action(#"{"kind":"hologram","label":"Wave"}"#) == .other(label: "Wave"))
        #expect(throws: DecodingError.self) { try action(#"{"kind":"terminal","label":"Run"}"#) }
    }

    @Test("a level this app does not know counts as wrong, never as well")
    func unknownLevel() throws {
        let page = try SetupAnswers.decoded(SetupAnswers.page(problems: [
            SetupAnswers.problem("a", "x", "note"), SetupAnswers.problem("b", "x", "dire"),
            SetupAnswers.problem("c", "x", "stop"), SetupAnswers.problem("d", "x", "off"),
        ]))
        #expect(page.wrong.map(\.check) == ["c", "b"])
        #expect(page.notes.map(\.check) == ["a", "d"])
        #expect(page.notes.map { SetupMark($0.level) } == [.so, .off])
    }

    @Test("nobody is told twice what waits in the setup or was left for later, and what stops eido always counts")
    func broken() throws {
        let settings = #"{"kind":"setting","label":"Save","settings":[{"key":"MADE_UP","ask":"It"}]}"#
        let page = try SetupAnswers.decoded(SetupAnswers.page(
            features: [
                SetupAnswers.feature("mac", "part", [SetupAnswers.step("a")]),
                SetupAnswers.feature("backup", "off", [SetupAnswers.step("b", "skipped")]),
                SetupAnswers.feature("mail", "on", [SetupAnswers.step("c", "changed"), SetupAnswers.step("d", action: settings)]),
            ],
            problems: [
                SetupAnswers.problem("mac.login", "off", "warn"), SetupAnswers.problem("mac.parts", "missing", "stop"),
                SetupAnswers.problem("backup.setup", "no-password", "warn", feature: "backup"),
                SetupAnswers.problem("mail.connection", "changed", "warn", feature: "mail"),
                SetupAnswers.problem("things.sync", "failing", "warn", feature: "things"),
                SetupAnswers.problem("mac.settings", "put-back", "note", says: "It put the old one back."),
            ],
            forYou: ["mac/a", "mail/c"]))
        #expect(page.wrong.count == 5)
        #expect(page.broken.map(\.check) == ["mac.parts", "mail.connection", "things.sync"])
        let setting = try #require(page.step("mail/d")).step, command = try #require(page.step("mac/a")).step
        #expect(page.putBack(for: setting)?.says == "It put the old one back.")
        #expect(page.putBack(for: command) == nil, "it saves no setting")
    }

    // MARK: Actions

    @Test("a card this app has opens with its parameters, and any other is for the Mac")
    func cards() {
        #expect(SetupActionWords.card("connections", ["connector": "gmail"]) == ThingRef(.connections, ["connector": "gmail"]))
        #expect(SetupActionWords.card("setup", [:]) == ThingRef(.setup))
        #expect(SetupActionWords.card("folders", [:]) == nil)
        #expect(SetupActionWords.card("document", ["id": "a"]) == nil, "it needs a document, so no step opens it")
    }

    @Test("alerts are turned on where this app has them, without the web app's Home Screen icon")
    func alerts() throws {
        #expect(SetupActionWords.card("devices", [:], of: "alerts") == ThingRef(.look))
        #expect(SetupActionWords.card("devices", [:], of: "passkeys") == ThingRef(.devices))
        let page = try SetupAnswers.decoded(#"""
            {"mac":"answering","problems":[],"forYou":[],"repaired":[],"settled":true,"features":[{"id":"alerts","title":"Alerts",
            "group":"start","needed":false,"tip":"What it is.","state":"off","steps":[{"id":"device","version":1,"title":"Turn on alerts",
            "state":"todo","how":"Add eido to the Home Screen first.","optional":false,"ticks":false,
            "action":{"kind":"open","label":"Turn on alerts here","thing":"devices"}},{"id":"drive","version":1,"title":"Connect a drive",
            "state":"todo","how":"Name it first.","optional":false,"ticks":false,
            "action":{"kind":"terminal","label":"Run","command":"true"}}]}]}
            """#)
        let device = try #require(page.step("alerts/device")), drive = try #require(page.step("alerts/drive"))
        #expect(SetupActionWords.how(device) == nil)
        #expect(SetupActionWords.how(drive) == "Name it first.")
    }

    @Test("only a plain https page of a site eido sends people to is opened", arguments: [
        ("https://claude.ai/settings/connectors", true), ("https://github.com/mgwedd/mac-mcp-relay", true),
        ("http://claude.ai/", false), ("https://claude.ai.example.com/", false), ("https://example.com/claude.ai", false),
        ("https://claude.ai@example.com/", false), ("https://sam@claude.ai/", false), ("https://claude.ai:8443/", false),
        ("eido://claude.ai", false),
    ])
    func pages(address: String, opens: Bool) {
        #expect((SetupActionWords.page(address) != nil) == opens)
    }

    @Test("a pane is named the way macOS names it, and an unknown one still says where to look")
    func panes() {
        #expect(SetupActionWords.path(to: "full-disk-access")
            == "System Settings on your Mac > Privacy & Security > Full Disk Access")
        #expect(SetupActionWords.path(to: "storage") == "System Settings on your Mac > General > Storage")
        #expect(SetupActionWords.path(to: "tomorrow") == "System Settings on your Mac")
    }

    @Test("a pane that is one switch is not named twice")
    func rows() {
        #expect(SetupActionWords.row("FileVault", in: "filevault") == nil)
        #expect(SetupActionWords.row("Things, under node", in: "automation") == "Things, under node")
        #expect(SetupActionWords.row("Storage", in: "tomorrow") == "Storage")
    }

    @Test("eido's own commands say which folder they need")
    func commands() {
        #expect(TerminalCommand.place(of: "p=~/x; pnpm --silent run it > $p") == "In Terminal on your Mac, in eido's folder")
        #expect(TerminalCommand.place(of: "brew install restic") == "In Terminal on your Mac")
    }

    private static let bridge = [
        SetupAction.Field(key: "MADE_UP_USERNAME", ask: "Username from Bridge", hint: nil, value: nil),
        SetupAction.Field(key: "MADE_UP_KIND", ask: "Bridge", hint: nil, value: nil),
        SetupAction.Field(key: "MADE_UP_SYNC", ask: nil, hint: nil, value: "1"),
    ]

    @Test("a setting is sent trimmed with its fixed values, and a field left empty is said")
    func settings() {
        #expect(SetupActionWords.settings(Self.bridge, typed: ["MADE_UP_USERNAME": " sam ", "MADE_UP_KIND": "a"]) == [
            GateActs.Setting(key: "MADE_UP_USERNAME", value: "sam"), GateActs.Setting(key: "MADE_UP_KIND", value: "a"),
            GateActs.Setting(key: "MADE_UP_SYNC", value: "1"),
        ])
        let typed = ["MADE_UP_USERNAME": "  ", "MADE_UP_KIND": "a"]
        #expect(SetupActionWords.problems(Self.bridge, typed: typed) == ["MADE_UP_USERNAME": "Fill this in."])
    }

    @Test("an email address is typed as people know it, and sent with the kind the Mac wants", arguments: [
        (" you@example.com ", "mailto:you@example.com", true), ("mailto:you@example.com", "mailto:you@example.com", true),
        ("https://example.com/me", "https://example.com/me", true), ("you@example", "mailto:you@example", false),
        ("you", "mailto:you", false), ("you and me@example.com", "mailto:you and me@example.com", false),
    ])
    func email(typed: String, sent: String, isWhole: Bool) {
        let field = SetupAction.Field(key: "MADE_UP_CONTACT", ask: "Your email address", hint: "mailto:you@example.com", value: nil)
        #expect(SetupActionWords.typedHint(field.hint) == "you@example.com")
        #expect(SetupActionWords.settings([field], typed: ["MADE_UP_CONTACT": typed]).map(\.value) == [sent])
        #expect(SetupActionWords.problems([field], typed: ["MADE_UP_CONTACT": typed])
            == (isWhole ? [:] : ["MADE_UP_CONTACT": "Type a whole email address."]))
    }

    @Test("the Mac's reason lands under the field it names, in that field's own words")
    func refusedField() {
        #expect(SetupActionWords.refused(Self.bridge, "MADE_UP_USERNAME does not take that value here")
            == ["MADE_UP_USERNAME": "Username from Bridge does not take that value here."])
        #expect(SetupActionWords.refused(Self.bridge, "something else") == nil)
    }

    @Test("a field for a secret is never asked for on the iPhone", arguments: [
        ("MADE_UP_PASSWORD", true), ("MADE_UP_CLIENT_SECRET", true), ("MADE_UP_API_KEY", true), ("MADE_UP_CLIENT_ID", false),
    ])
    func secrets(key: String, isSecret: Bool) {
        #expect(SetupAction.Field(key: key, ask: "Type it", hint: nil, value: nil).isSecret == isSecret)
    }
}
