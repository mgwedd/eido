import Foundation
import Testing

@testable import Eido

/// Reading the rules, and the one way each kind of change is saved.
@MainActor
struct AccessModelTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: AccessModel
    private let session: Session

    private nonisolated static let first = String(repeating: "a", count: 64)
    private nonisolated static let second = String(repeating: "b", count: 64)
    private nonisolated static let rules =
        #"{"edition":1,"dial":3,"groups":[],"lines":[{"party":"claude","thing":"area:money","see":0,"hide":["amounts"],"act":0}]}"#

    private nonisolated static func view(_ rules: String = Self.rules, hash: String = Self.first, more: String = "") -> String {
        #"{"verified":true,"chosen":true,"review":false,"suggestions":[],"rules":\#(rules),"hash":"\#(hash)"\#(more)}"#
    }

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        gate.answers("GET /api/gate/access", Self.view())
        session = try settingsTestSession(gate.transport, signer: signer)
        model = AccessModel(session: session)
    }

    /// The gate's side of a signed change: it sends back the rules it was given beside their hash, and
    /// takes them only with a signature over them.
    private func takesSigned(sendingBack other: String? = nil) {
        let gate = gate
        gate.answers("POST /api/gate/access/prepare") { body in
            let text = String(
                decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes]),
                as: UTF8.self)
            let change = SettingsTestGate.Change(target: "access-rules", payload: other ?? text)
            var answer = try #require(
                try JSONSerialization.jsonObject(with: Data(gate.approval(change).utf8)) as? [String: Any])
            answer["payload"] = nil
            answer["value"] = try JSONSerialization.jsonObject(with: Data((other ?? text).utf8))
            return (200, String(decoding: try JSONSerialization.data(withJSONObject: answer), as: UTF8.self))
        }
        gate.answers("POST /api/gate/access/complete") { body in
            guard gate.accepts(body["authorization"]), let value = body["value"] as? [String: Any],
                  let rules = value["rules"]
            else { return (409, #"{"error":{"code":"already_decided","message":"No."}}"#) }
            let text = String(decoding: try JSONSerialization.data(withJSONObject: rules), as: UTF8.self)
            gate.answers("GET /api/gate/access", Self.view(text, hash: Self.second))
            return (200, Self.view(text, hash: Self.second))
        }
    }

    private func turn(_ dial: Int) throws {
        var book = try #require(model.book)
        book.dial = dial
        model.edit(book)
    }

    @Test("turning the dial up is signed over exactly these rules and the ones they replace")
    func opens() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        t.takesSigned()
        try t.turn(4)
        let plan = try #require(t.model.plan)
        #expect(plan.needsFace)
        #expect(plan.dial == "Balanced to Open")
        #expect(plan.outside == "Claude")
        #expect(plan.opens.contains { $0.name == "Email for Claude" && $0.text.hasPrefix("a short summary \u{2192} most") })
        #expect(plan.opens.allSatisfy { $0.pair.thing != "area:money" }, "its own rule holds money back")
        #expect(await t.model.save())
        #expect(t.gate.accepted == ["access-rules"])
        #expect(t.signer.signCount == 1)
        #expect(t.model.plan == nil)
        #expect(t.model.book?.dial == 4)
    }

    @Test("turning the dial down takes a press and no Face ID")
    func closes() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        t.gate.answers("POST /api/gate/access/close") { body in
            #expect(body["replaces"] as? String == Self.first)
            return (200, Self.view(Self.rules.replacingOccurrences(of: #""dial":3"#, with: #""dial":2"#), hash: Self.second))
        }
        try t.turn(2)
        #expect(t.model.plan?.needsFace == false)
        #expect(t.model.plan?.opens == [])
        #expect(await t.model.save())
        #expect(t.signer.signCount == 0)
        #expect(t.model.book?.dial == 2)
    }

    @Test("a gate that prepared other rules gets no signature")
    func different() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        t.takesSigned(sendingBack: #"{"replaces":"\#(Self.first)","rules":{"dial":5,"edition":1,"groups":[],"lines":[]}}"#)
        try t.turn(4)
        #expect(await !t.model.save())
        #expect(t.signer.signCount == 0)
        #expect(t.model.note?.text == ControlProblem.different.message)
        #expect(t.model.plan != nil, "the change is still there to try again")
    }

    @Test("a press that the gate finds opens something this app can't name is not signed here")
    func opensAfterAll() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        t.gate.answers("POST /api/gate/access/close", 409, #"{"error":{"code":"opens_access","message":"No."}}"#)
        try t.turn(2)
        #expect(await !t.model.save())
        #expect(t.model.plan?.isUnclear == true)
        #expect(t.model.note?.text == "This opens something after all. Nothing was changed.")
        t.takesSigned()
        #expect(await !t.model.save())
        #expect(t.signer.signCount == 0)
        #expect(t.gate.accepted == [])
    }

    @Test("rules that changed elsewhere put the change aside and never carry it over")
    func stale() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        try t.turn(2)
        t.gate.answers("GET /api/gate/access", Self.view(hash: Self.second))
        await t.model.loader.refresh()
        t.model.settle()
        #expect(t.model.plan == nil)
        #expect(t.model.note?.isProblem == true)
        #expect(!t.gate.asked.contains("POST /api/gate/access/close"))
    }

    @Test("with no answer to a change, the rules in force say what became of it", arguments: [true, false])
    func unconfirmed(wasMade: Bool) async throws {
        let t = try Self()
        await t.model.loader.refresh()
        let after = Self.rules.replacingOccurrences(of: #""dial":3"#, with: #""dial":2"#)
        let gate = t.gate
        gate.answers("POST /api/gate/access/close") { _ in
            if wasMade { gate.answers("GET /api/gate/access", Self.view(after, hash: Self.second)) }
            throw URLError(.networkConnectionLost)
        }
        try t.turn(2)
        #expect(await t.model.save() == wasMade)
        #expect(t.model.book?.dial == 2, "in force, or still to be tried again")
        #expect((t.model.plan == nil) == wasMade)
        #expect(t.model.note?.isProblem == !wasMade)
    }

    @Test("when the rules can't be read either, the owner can look again and nothing is repeated")
    func unknown() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        let gate = t.gate
        gate.answers("POST /api/gate/access/close") { _ in
            gate.answers("GET /api/gate/access") { _ in throw URLError(.timedOut) }
            throw URLError(.timedOut)
        }
        try t.turn(2)
        #expect(await !t.model.save())
        #expect(t.model.note?.asksToLook == true)
        gate.answers("GET /api/gate/access", Self.view())
        await t.model.lookAgain()
        #expect(t.model.note?.text == "No answer came back. Nothing was changed. Try again.")
        #expect(gate.asked.filter { $0 == "POST /api/gate/access/close" }.count == 1)
    }

    @Test("what a closing would drop is asked before the press, and only where something waits")
    func drops() async throws {
        let t = try Self()
        t.gate.answers(
            "GET /api/gate/access", Self.view(more: #","waiting":[{"party":"claude","area":"todos","count":4}]"#))
        t.gate.answers("POST /api/gate/access/close/drops", #"{"drops":[{"party":"claude","area":"todos","count":3},{"party":"claude","area":"email","count":1}]}"#)
        await t.model.loader.refresh()
        try t.turn(4)
        await t.model.countDrops()
        #expect(t.model.drops == 0, "opening drops nothing")
        try t.turn(0)
        await t.model.countDrops()
        #expect(t.model.drops == 4)
        let plan = try #require(t.model.plan)
        #expect(AccessPlanView.after(plan, drops: 4, switches: t.model.switches).contains("4 changes waiting for you will be dropped."))
    }

    @Test("nothing is signed before the gate has said what that switches on again")
    func leftovers() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(
            more: #","off":["calendar_events","propose_email"],"carried":[{"kind":"things.add_todo","act":2}]"#))
        await t.model.loader.refresh()
        t.takesSigned()
        try t.turn(4)
        let plan = try #require(t.model.plan)
        #expect(plan.endsCarried)
        #expect(AccessPlanView.button(plan) == "Allow")
        #expect(t.model.switches == .asking)
        #expect(await !t.model.save())

        t.gate.answers("POST /api/gate/access/prepare/tools", 503, #"{"error":{"code":"unavailable","message":"No."}}"#)
        await t.model.ask()
        #expect(t.model.switches == .failed)
        #expect(await !t.model.save())
        #expect(t.signer.signCount == 0)

        t.gate.answers("POST /api/gate/access/prepare/tools") { body in
            #expect(body["replaces"] as? String == Self.first)
            #expect((body["rules"] as? [String: Any])?["dial"] as? Int == 4)
            return (200, #"{"tools":["calendar_events","propose_email"]}"#)
        }
        await t.model.askSwitches()
        #expect(AccessPlanView.after(plan, drops: 0, switches: t.model.switches)
            .contains("Switches on what you had off: seeing events, writing email."))
        #expect(await t.model.save())
        #expect(t.gate.accepted == ["access-rules"])
    }

    @Test("closing asks nothing of what was switched off, since only a signature brings it back")
    func closesWithToolsOff() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(more: #","off":["propose_email"]"#))
        await t.model.loader.refresh()
        try t.turn(2)
        await t.model.ask()
        #expect(t.model.switches == .nothing)
        #expect(!t.gate.asked.contains("POST /api/gate/access/prepare/tools"))
    }

    @Test("rules that failed their check are signed whatever the change is")
    func unverified() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view().replacingOccurrences(of: #""verified":true"#, with: #""verified":false"#))
        await t.model.loader.refresh()
        try t.turn(2)
        #expect(t.model.plan?.needsFace == true)
        #expect(t.model.switches.words == "Switches on anything you had off.")
    }

    @Test("the words of a change say what goes, and that nothing changes only when nothing does")
    func words() async throws {
        let t = try Self()
        await t.model.loader.refresh()
        var book = try #require(t.model.book)
        book.lines = []
        t.model.edit(book)
        let plan = try #require(t.model.plan)
        #expect(AccessPlanView.after(plan, drops: 0, switches: .nothing).first == "Removes your rule: Money.")
        #expect(AccessWords.gone(["Garden", "Email", "Texts", "Money"]) == "Removes your rules: Garden, Email, Texts and 1 more.")
        book = try #require(t.model.sheet?.book)
        book.groups = [AccessGroup(id: "ada", kind: .person, name: "Ada", match: ["ada@example.com"], about: "", areas: [])]
        t.model.edit(book)
        let new = try #require(t.model.plan)
        #expect(AccessPlanView.after(new, drops: 0, switches: .nothing) == ["Nothing changes for anyone."])
        #expect(!new.isUnclear)
    }

    @Test("the button that closes a rule says what it takes away")
    func stopTitles() throws {
        let ada = AccessGroup(id: "ada", kind: .person, name: "Ada", match: ["ada@example.com"], about: "", areas: [])
        let trip = AccessGroup(id: "trip", kind: .topic, name: "Trip", match: [], about: "", areas: [.email])
        let book = AccessBook(edition: 1, dial: 0, groups: [ada, trip], lines: [])
        let eido = try #require(AccessParty.known.first { $0.id == "eido" })
        let claude = try #require(AccessParty.known.first { $0.id == "claude" })
        let title = { (thing: String, party: AccessParty) in AccessRuleView.stopTitle(book, thing, party) }
        #expect(title("area:email", claude) == "Stop all email for Claude")
        #expect(title("area:calendar", claude) == "Stop the whole calendar for Claude")
        #expect(title("area:todos", eido) == "Stop eido changing to-dos")
        #expect(title("group:email/trip+ada", claude) == "Stop everything about Trip from Ada in email for Claude")
        #expect(title("group:ada", eido) == "Stop eido changing anything from Ada")
        #expect(title("item:docs:one", claude) == "Stop this item for Claude")
    }

    @Test("rules from a newer eido, and an eido without rules, are said and not guessed")
    func versions() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(#"{"edition":9,"dial":1,"groups":[],"lines":[]}"#))
        await t.model.loader.refresh()
        #expect(t.model.loader.value == .appTooOld)
        #expect(t.model.book == nil)
        t.gate.answers("GET /api/gate/access", 404, #"{"error":{"code":"not_found","message":"No."}}"#)
        await t.model.loader.refresh()
        #expect(t.model.loader.value == .macTooOld)
    }

    @Test("stopping someone closes every rule about them, and leaves the others alone")
    func stops() throws {
        let ada = AccessGroup(id: "ada", kind: .person, name: "Ada", match: ["ada@example.com"], about: "", areas: [])
        let trip = AccessGroup(id: "trip", kind: .topic, name: "Trip", match: [], about: "", areas: [.email])
        let book = AccessBook(edition: 1, dial: 0, groups: [ada, trip], lines: [
            AccessLine(party: "claude", thing: "group:trip+ada", see: 100, hide: []),
            AccessLine(party: "claude", thing: "group:trip", see: 45, hide: []),
        ])
        let next = book.stopping(AccessPair(thing: "group:ada", party: "claude"), carried: false)
        #expect(next.line(AccessPair(thing: "group:trip+ada", party: "claude"))?.see == 0)
        #expect(next.line(AccessPair(thing: "group:ada", party: "claude"))?.see == 0)
        #expect(next.line(AccessPair(thing: "group:trip", party: "claude"))?.see == 45)
        #expect(!AccessComparison(from: book, to: next).opens)
    }

    private nonisolated static func withAda(_ match: String, name: String = "Ada", see: Int = 0) -> String {
        #"""
        {"edition":1,"dial":3,"groups":[{"id":"ada","kind":"person","name":"\#(name)","match":[\#(match)],"about":"","areas":[]}],
        "lines":[{"party":"claude","thing":"group:ada","see":\#(see),"hide":[],"act":0}]}
        """#
    }

    @Test("who a rule is about is shown by address, and what is signed names every group that is not as it was signed")
    func groups() async throws {
        let t = try Self()
        let signed = Self.withAda(#""ada@example.com","old@example.com""#)
        t.gate.answers("GET /api/gate/access", Self.view(
            Self.withAda(#""ada@example.com","eve\u202e@example.org""#, name: "Ada M"), more: #","signed":\#(signed)"#))
        await t.model.loader.refresh()
        #expect(t.model.book?.holdings("group:ada").map(\.entries) == [["ada@example.com", "eve[U+202E]@example.org"]])
        #expect(t.model.book?.holdings("area:email") == [])
        try t.turn(4)
        // The change on screen is only the dial, and the signature is over the groups as well.
        let plan = try #require(t.model.plan)
        #expect(plan.groups == [AccessGroupChange(id: "ada", name: "Ada M", what: "Changed", parts: [
            .init(label: "Was called", entries: ["Ada"]), .init(label: "Added", entries: ["eve[U+202E]@example.org"]),
            .init(label: "Taken out", entries: ["old@example.com"]),
        ])])
        // Putting back what was signed changes who is in force, so it says that instead.
        let sheet = try #require(t.model.sheet)
        t.model.edit(sheet.book.puttingBack(try #require(sheet.signed)))
        #expect(t.model.plan?.needsFace == true)
        #expect(t.model.plan?.groups.first?.parts.contains(.init(label: "Added", entries: ["old@example.com"])) == true)
        var without = sheet.book
        without.groups = []
        without.lines = []
        t.model.edit(without)
        #expect(t.model.plan?.groups == [AccessGroupChange(id: "ada", name: "Ada", what: "Taken out", parts: [])])
    }

    @Test("a row of what is signed holds the addresses of the one it is about")
    func rowsHoldAddresses() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(Self.withAda(#""ada@example.com""#)))
        await t.model.loader.refresh()
        let book = try #require(t.model.book)
        t.model.edit(book.reading(100, hiding: [], for: AccessPair(thing: "group:ada", party: "claude"), in: .email))
        let plan = try #require(t.model.plan)
        #expect(!plan.opens.isEmpty)
        #expect(plan.opens.allSatisfy { $0.holdings.map(\.entries) == [["ada@example.com"]] })
        #expect(plan.groups == [], "nothing about the group itself is different")
    }

    @Test("with rules that failed their check, every group is new to what is signed")
    func groupsUnverified() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(Self.withAda(#""ada@example.com""#))
            .replacingOccurrences(of: #""verified":true"#, with: #""verified":false"#))
        await t.model.loader.refresh()
        try t.turn(2)
        #expect(t.model.plan?.groups.map(\.what) == ["New"])
        #expect(t.model.plan?.groups.first?.parts == [.init(label: "Stands for", entries: ["ada@example.com"])])
    }

    @Test("rules signed before that this version can't read are not passed over")
    func signedUnknown() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/access", Self.view(more: #","signed":{"edition":9,"dial":1,"groups":[],"lines":[]}"#))
        await t.model.loader.refresh()
        #expect(t.model.loader.value == .appTooOld)
    }

    @Test("a long list of addresses is short until it is tapped, and a kind of sender says what it is")
    func entries() {
        #expect(AccessEntries.words(["a", "b", "c", "d", "e"], isWhole: false) == "a, b, c and 2 more")
        #expect(AccessEntries.words(["a", "b", "c", "d"], isWhole: true) == "a\nb\nc\nd")
        let kind = AccessGroup(id: "k", kind: .sender, name: "Friends", match: ["bulk"], about: "", areas: [])
        #expect(AccessHolding.entries(kind) == ["Newsletters and automatic mail"])
        let topic = AccessGroup(id: "t", kind: .topic, name: "Trip", match: [], about: "flights and rooms", areas: [.email])
        #expect(AccessHolding.entries(topic) == ["flights and rooms"])
    }

    @Test("the demo closes at once, opens with a signature, and offers the way back")
    func demo() async throws {
        let session = try settingsTestSession(DemoServer(), signer: SoftwareSigner(hasKey: true), isDemo: true)
        let model = AccessModel(session: session, thing: "group:marina", party: "claude")
        await model.loader.refresh()
        let book = try #require(model.book)
        #expect(model.shownThing(in: book) == "group:marina")
        let pair = AccessPair(thing: "group:marina", party: "claude")
        #expect(book.sentence(pair, in: .email).map(\.text).joined()
            == "Claude gets every word of email and texts about any topic from Harbor Marina, with account numbers hidden, and asks as usual.")
        model.edit(book.stopping(pair, carried: false))
        #expect(model.plan?.needsFace == false)
        #expect(await model.save())
        let sheet = try #require(model.sheet)
        let signed = try #require(sheet.signed)
        #expect(signed == book)
        model.edit(sheet.book.puttingBack(signed))
        #expect(model.plan?.needsFace == true)
        #expect(await model.save())
        #expect(model.book == book)
        #expect(model.sheet?.signed == nil)
    }
}
