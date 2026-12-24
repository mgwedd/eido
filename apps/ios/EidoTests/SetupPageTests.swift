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

    // MARK: Actions

    @Test("a card this app has opens with its parameters, and any other is for the Mac")
    func cards() {
        #expect(SetupActionWords.card("connections", ["connector": "gmail"]) == ThingRef(.connections, ["connector": "gmail"]))
        #expect(SetupActionWords.card("setup", [:]) == ThingRef(.setup))
        #expect(SetupActionWords.card("folders", [:]) == nil)
        #expect(SetupActionWords.card("document", ["id": "a"]) == nil, "it needs a document, so no step opens it")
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
        #expect(SetupActionWords.path(to: "tomorrow") == "System Settings on your Mac")
    }

    @Test("eido's own commands say which folder they need")
    func commands() {
        #expect(TerminalCommand.place(of: "p=~/x; pnpm --silent run it > $p") == "In Terminal on your Mac, in eido's folder")
        #expect(TerminalCommand.place(of: "brew install restic") == "In Terminal on your Mac")
    }

    private static let bridge = [
        SetupAction.Field(key: "EIDO_BRIDGE_USERNAME", ask: "Username from Bridge", hint: nil, value: nil),
        SetupAction.Field(key: "EIDO_BRIDGE", ask: "Bridge", hint: nil, value: nil),
        SetupAction.Field(key: "EIDO_SYNC", ask: nil, hint: nil, value: "1"),
    ]

    @Test("a setting is sent trimmed with its fixed values, and not at all while a field is empty")
    func settings() {
        #expect(SetupActionWords.settings(Self.bridge, typed: ["EIDO_BRIDGE_USERNAME": " sam ", "EIDO_BRIDGE": "a"]) == [
            GateActs.Setting(key: "EIDO_BRIDGE_USERNAME", value: "sam"), GateActs.Setting(key: "EIDO_BRIDGE", value: "a"),
            GateActs.Setting(key: "EIDO_SYNC", value: "1"),
        ])
        let typed = ["EIDO_BRIDGE_USERNAME": "  ", "EIDO_BRIDGE": "a"]
        #expect(SetupActionWords.settings(Self.bridge, typed: typed) == nil)
        #expect(SetupActionWords.empty(Self.bridge, typed: typed) == ["EIDO_BRIDGE_USERNAME": "Fill this in."])
    }

    @Test("the Mac's reason lands under the field it names, in that field's own words")
    func refusedField() {
        #expect(SetupActionWords.refused(Self.bridge, "EIDO_BRIDGE_USERNAME does not take that value here")
            == ["EIDO_BRIDGE_USERNAME": "Username from Bridge does not take that value here."])
        #expect(SetupActionWords.refused(Self.bridge, "something else") == nil)
    }

    @Test("a field for a secret is never asked for on the iPhone", arguments: [
        ("EIDO_BRIDGE_PASSWORD", true), ("EIDO_CLIENT_SECRET", true), ("EIDO_API_KEY", true), ("EIDO_GOOGLE_CLIENT_ID", false),
    ])
    func secrets(key: String, isSecret: Bool) {
        #expect(SetupAction.Field(key: key, ask: "Type it", hint: nil, value: nil).isSecret == isSecret)
    }
}
