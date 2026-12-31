import Foundation
import Testing

@testable import Eido

struct SetupWalkTests {
    /// Texts were begun, and eido needs the Mac's own step.
    private func page(texts: [String]? = nil, mac: String = "todo") throws -> SetupPage {
        let steps = texts ?? [SetupAnswers.step("a", ticks: false), SetupAnswers.step("b")]
        return try SetupAnswers.decoded(SetupAnswers.page(
            features: [
                SetupAnswers.feature("texts", "part", steps),
                SetupAnswers.feature("mac", "off", needed: true, [SetupAnswers.step("login", mac)]),
            ],
            forYou: ["texts/a", "texts/b"] + (mac == "todo" ? ["mac/login"] : [])))
    }

    @Test("what eido needs comes first, then each step in turn, then the list")
    func order() throws {
        let page = try page()
        var walk = SetupWalk(page)
        #expect(walk.key == "mac/login")
        walk = walk.going(.done, in: page)
        #expect(walk.key == "texts/a")
        #expect(walk.said == "Done. Next: Step a.")
        walk = walk.going(.later, in: page).going(.later, in: page)
        #expect(walk.key == nil)
        #expect(walk.said == "Left for later. Nothing left here.")
    }

    @Test("what an update changed comes before what eido needs")
    func changedFirst() throws {
        let page = try page(texts: [SetupAnswers.step("a"), SetupAnswers.step("b", "changed")])
        #expect(page.forPerson.map(\.key) == ["texts/b", "mac/login", "texts/a"])
    }

    @Test("what eido needs and was left for later can be gone through again, and nothing else")
    func later() throws {
        let page = try SetupAnswers.decoded(SetupAnswers.page(features: [
            SetupAnswers.feature("texts", "off", [SetupAnswers.step("a", "skipped")]),
            SetupAnswers.feature("mac", "on", needed: true, [
                SetupAnswers.step("login", "skipped"), SetupAnswers.step("extra", "skipped", optional: true),
                SetupAnswers.step("disk", "skipped"),
            ]),
        ]))
        #expect(SetupWalk(page).key == nil)
        let walk = SetupWalk(page, within: .later)
        #expect(walk.key == "mac/login")
        #expect(walk.going(.done, in: page).key == "mac/disk")
        #expect(walk.going(.done, in: page).going(.later, in: page).key == nil)
    }

    @Test("a feature is marked as waiting only while a step of it waits for this person")
    func marks() throws {
        let page = try SetupAnswers.decoded(SetupAnswers.page(
            features: [
                SetupAnswers.feature("mac", "part", [SetupAnswers.step("a")]),
                SetupAnswers.feature("texts", "part", [SetupAnswers.step("b", "done"), SetupAnswers.step("c")]),
                SetupAnswers.feature("mail", "on", [SetupAnswers.step("d", "done")]),
                SetupAnswers.feature("files", "on", [SetupAnswers.step("e", "changed")]),
            ],
            forYou: ["mac/a", "files/e"]))
        #expect(page.features.map { page.mark(of: $0) } == [.waits, .off, .so, .waits])
    }

    @Test("a feature opens at what changed, then what is to do, then the optional, and what was left last")
    func openSteps() throws {
        let page = try page(texts: [
            SetupAnswers.step("left", "skipped"), SetupAnswers.step("extra", optional: true), SetupAnswers.step("done", "done"),
            SetupAnswers.step("first"), SetupAnswers.step("again", "changed"), SetupAnswers.step("second"),
        ])
        #expect(page.features[0].openSteps.map(\.step.id) == ["again", "first", "second", "extra", "left"])
        #expect(SetupWalk(page, feature: "texts").key == "texts/again")
        #expect(SetupWalk(page, feature: "nothing-like-it").key == "mac/login")
    }

    @Test("the next step comes by itself once the Mac sees the one on screen done, and not before")
    func takesIn() throws {
        let walk = SetupWalk(try page(), feature: "texts")
        #expect(try walk.taking(page(mac: "done")).key == "texts/a", "something else moved")
        let done = try page(texts: [SetupAnswers.step("a", "done", ticks: false), SetupAnswers.step("b")])
        #expect(walk.taking(done).key == "texts/b")
        #expect(try walk.taking(page(texts: [SetupAnswers.step("c")])).key == "texts/c", "the step is gone")
    }

    @Test("Back shows the step before, though it is done, and it stays until the owner goes on")
    func back() throws {
        let page = try page(texts: [SetupAnswers.step("a", "done"), SetupAnswers.step("b")])
        let begun = try self.page()
        let back = SetupWalk(begun, feature: "texts").going(.done, in: page).goingBack(in: page)
        #expect(back.key == "texts/a")
        #expect(back.taking(page).key == "texts/a")
        #expect(back.going(.next, in: page).key == "texts/b")
        #expect(back.goingBack(in: page).key == nil)
    }
}

@MainActor
struct SetupModelTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: SetupModel

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        model = SetupModel(session: try settingsTestSession(gate.transport, signer: signer), feature: nil)
        gate.answers("GET /api/gate/setup", SetupAnswers.page(
            features: [SetupAnswers.feature("mac", "part", [SetupAnswers.step("a"), SetupAnswers.step("b", ticks: false)])],
            forYou: ["mac/a", "mac/b"]))
    }

    @Test("a step left for later is written down with its version, and the next one comes")
    func later() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/setup/records") { body in
            let isRight = body["step"] as? String == "mac/a" && body["version"] as? Int == 2 && body["state"] as? String == "skipped"
            return (isRight ? 200 : 400, "{}")
        }
        await t.model.read()
        #expect(t.model.title == "2 steps left")
        #expect(t.model.wait(after: 0) == nil, "nothing the Mac could notice")
        await t.model.record(try #require(t.model.step), .skipped)
        #expect(t.model.problem == nil)
        #expect(t.model.step?.key == "mac/b")
        #expect(t.model.wait(after: 0) == .seconds(4))
    }

    @Test("a step the Mac did not take stays, with the Mac's reason")
    func refused() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/setup/records", 409, #"{"code":"invalid_request","message":"that has changed meanwhile"}"#)
        await t.model.read()
        await t.model.record(try #require(t.model.step), .done)
        #expect(t.model.problem == "Not done: that has changed meanwhile.")
        #expect(t.model.step?.key == "mac/a")
    }

    @Test("a setup with something left for later is not called done, and it can be gone on with")
    func leftForLater() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page(
            features: [SetupAnswers.feature("mac", "on", needed: true, [SetupAnswers.step("a", "skipped")])]))
        await t.model.read()
        #expect(t.model.step == nil)
        #expect(t.model.title == "1 step left for later")
        t.model.openLater()
        #expect(t.model.step?.key == "mac/a")
        #expect(SetupModel.title(left: 0) == "All set")
        #expect(SetupModel.title(left: 0, later: 2, settled: true) == "What eido can do")
    }

    @Test("the new defaults put off in the setup are put off on My day too")
    func defaultsPutOff() async throws {
        let signer = SoftwareSigner(hasKey: true)
        let gate = try SettingsTestGate(signer: signer)
        gate.answers("GET /api/gate/setup", SetupAnswers.page(
            features: [SetupAnswers.feature("access", "part", [SetupAnswers.step("defaults"), SetupAnswers.step("b")])],
            forYou: ["access/defaults", "access/b"]))
        gate.answers("POST /api/gate/setup/records", "{}")
        let defaults = try #require(UserDefaults(suiteName: "SetupModelTests.\(UUID().uuidString)"))
        let memory = DayNoticeMemory(defaults: defaults)
        let model = SetupModel(session: try settingsTestSession(gate.transport, signer: signer), feature: nil, memory: memory)
        await model.read()
        await model.record(try #require(model.step), .skipped)
        #expect(memory.putOffDefaults == AccessDial.latest)
        #expect(model.step?.key == "access/b")
    }

    @Test("while the part that writes steps down is away, no step looks undone")
    func macAway() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page(
            mac: "not-answering", features: [SetupAnswers.feature("mac", "off", [SetupAnswers.step("a")])]))
        await t.model.read()
        #expect(t.model.walk == nil)
        #expect(t.model.title == nil)
        #expect(t.model.wait(after: 0) == .seconds(4))
    }

    @Test("a card left open stops asking after a while")
    func pace() {
        #expect(Pace.gentle(0) == .seconds(4))
        #expect(Pace.gentle(20) == .seconds(20))
        #expect(Pace.gentle(40) == nil)
        #expect(Pace.following(0) == .seconds(2))
        #expect(Pace.following(500) == .seconds(10))
    }
}
