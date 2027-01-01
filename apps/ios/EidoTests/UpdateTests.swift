import Foundation
import Testing

@testable import Eido

/// Made-up answers of `GET /update`, in the shape of `stack-update.schema.json`.
private enum UpdateAnswers {
    static let old = String(repeating: "1", count: 40)
    static let new = String(repeating: "2", count: 40)
    static let offerId = String(repeating: "Q", count: 43)
    static let ends = "2026-05-01T10:30:00.000Z"
    static let offer = #""offer":{"id":"\#(offerId)","from":"\#(old)","expiresAt":"\#(ends)","commit":"\#(new)","news":[{"title":"Faster search","text":"Half the time.","kind":"better"}],"details":["A clearer name"],"more":3,"databaseChanges":true,"macSteps":["Sign in to Things"],"testsNotRun":["the reader"]}"#
    static let looked = #""lookedAt":"2026-05-01T09:00:00.000Z""#

    static func answer(_ parts: String...) -> String {
        "{" + ([#""running":{"commit":"\#(old)"}"#, #""daily":false"#, #""looking":false"#] + parts).joined(separator: ",") + "}"
    }

    static func run(_ phase: String) -> String {
        #""run":{"commit":"\#(new)","phase":"\#(phase)","startedAt":"2026-05-01T10:00:00.000Z"}"#
    }

    static func last(_ result: String, at: String = "2026-05-01T10:04:00.000Z", seen: Bool = false) -> String {
        #""last":{"from":"\#(old)","commit":"\#(new)","result":"\#(result)","why":"did_not_start","at":"\#(at)","news":[],"seen":\#(seen)}"#
    }

    static func decoded(_ text: String) throws -> EidoUpdate {
        try JSONDecoder().decode(EidoUpdate.self, from: Data(text.utf8))
    }
}

struct UpdateWatchTests {
    private let start = Date(timeIntervalSince1970: 1_777_629_600)
    private func update(_ parts: String...) throws -> EidoUpdate {
        try UpdateAnswers.decoded("{" + (parts + [#""daily":false"#, #""looking":false"#]).joined(separator: ",") + "}")
    }

    @Test("an approved update is followed from its start to its end")
    func follows() throws {
        let earlier = UpdateAnswers.last("went_back", at: "2026-04-01T10:00:00.000Z", seen: true)
        var watch = UpdateWatch.asked(at: start, isSure: true, lastAt: "2026-04-01T10:00:00.000Z")
        watch = watch.taking(try update(earlier), now: start.addingTimeInterval(5))
        #expect(watch.isFollowing, "the end of the update before this one is not this one's")
        watch = watch.taking(try update(earlier, UpdateAnswers.run("trying")), now: start.addingTimeInterval(20))
        guard case .running(let run, _) = watch else {
            Issue.record("it runs")
            return
        }
        #expect(run.phase == "trying")
        watch = watch.taking(try update(UpdateAnswers.last("installed")), now: start.addingTimeInterval(60))
        guard case .ended(let last) = watch else {
            Issue.record("it ended")
            return
        }
        #expect(last.result == "installed")
        #expect(try watch.taking(update(UpdateAnswers.last("installed", seen: true)), now: start) == watch, "it stays on screen")
    }

    @Test("an update the Mac never shows is said not to have started, and only after a while")
    func neverStarted() throws {
        let watch = UpdateWatch.asked(at: start, isSure: false, lastAt: nil)
        #expect(try watch.taking(update(), now: start.addingTimeInterval(89)) == watch)
        #expect(try watch.taking(update(), now: start.addingTimeInterval(90)) == .notStarted)
    }

    @Test("an end nobody read yet is shown, and one that was read is not")
    func unread() throws {
        #expect(try UpdateWatch.none.taking(update(UpdateAnswers.last("went_back", seen: true)), now: start) == .none)
        guard case .ended = UpdateWatch.none.taking(try update(UpdateAnswers.last("went_back")), now: start) else {
            Issue.record("it is news")
            return
        }
    }

    @Test("eido is called up to date only when the Mac looked and could install what it finds")
    func standing() throws {
        #expect(try UpdateModel.standing(update()) == nil)
        #expect(try UpdateModel.standing(update(UpdateAnswers.looked)) == .upToDate)
        #expect(try UpdateModel.standing(update(UpdateAnswers.looked, #""blocked":"disk_full""#)) == nil)
        #expect(try UpdateModel.standing(update(UpdateAnswers.looked, #""lookProblem":"checks_failed""#))
            == .problem("The newest version did not pass its tests, so it is held."))
        #expect(try UpdateModel.standing(update(UpdateAnswers.offer)) == .ready)
    }

    @Test("what has to be known first says what is tried, what is stored anew and what was not tested")
    func before() throws {
        let offer = try #require(update(UpdateAnswers.offer).offer)
        #expect(UpdateWords.before(offer) == [
            "Your Mac tries the new version first. If it does not work, eido goes back to the one you have.",
            "eido is away for about a minute while it restarts.",
            "This version stores your data in a new form. A copy is made first, so eido can go back.",
            "Tests not run: the reader.",
        ])
    }

    @Test("what going back cost is said also without the Mac's words")
    func cost() throws {
        let text = UpdateAnswers.last("went_back")
        let whole = try #require(update(text).last)
        #expect(UpdateWords.cost(whole) == nil)
        let lost = try #require(update(text.replacingOccurrences(of: #""seen":false"#, with: #""seen":false,"lost":true"#)).last)
        #expect(UpdateWords.cost(lost)
            == "What you asked, added or changed in the app while the new version ran was not kept.")
    }

    @Test("the news stands in its groups, and a kind this app does not know is not dropped")
    func groups() {
        let news = ["fixed", "new", "secret", "new"].map { EidoUpdate.News(title: $0, text: "x", kind: $0) }
        #expect(UpdateWords.groups(news).map { "\($0.title) \($0.items.count)" } == ["New 2", "Fixed 1", "Also 1"])
    }
}

/// The signed part: the payload is the offer on screen or nothing is signed (ADR 0024).
@MainActor
struct UpdateModelTests {
    private final class Clock { var now = Date(timeIntervalSince1970: 1_777_629_600) } // 2026-05-01T10:00:00Z

    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: UpdateModel
    private let clock = Clock()
    private let changes = Counter()
    private static let payload =
        #"{"action":"update.install","commit":"\#(UpdateAnswers.new)","expiresAt":"\#(UpdateAnswers.ends)","from":"\#(UpdateAnswers.old)","offer":"\#(UpdateAnswers.offerId)"}"#

    private init(pause: Duration = .zero) throws {
        gate = try SettingsTestGate(signer: signer)
        let session = try settingsTestSession(gate.transport, signer: signer)
        let clock = clock, changes = changes, payload = Self.payload, held = gate
        model = UpdateModel(
            api: session.gate.api, signer: session.signer, refused: { true }, changed: { changes.increment() },
            now: { clock.now }, pause: pause)
        held.answers("GET /api/gate/update", UpdateAnswers.answer(UpdateAnswers.looked, UpdateAnswers.offer))
        held.answers("POST /api/gate/update/seen", "{}")
        held.prepares("/api/gate/update/prepare", .init(target: "stack_update:install", payload: payload))
        held.answers("POST /api/gate/update/complete") { body in
            guard body["payload"] as? String == payload, held.accepts(body["authorization"]) else {
                return (403, SettingsTestGate.refusal)
            }
            return (202, UpdateAnswers.answer(UpdateAnswers.run("getting")))
        }
    }

    /// Reads the offer and approves it as it is on screen.
    private func approve() async throws {
        await model.read()
        await model.approve(try #require(model.loader.value?.offer))
    }

    private func answers(_ parts: String...) {
        gate.answers("GET /api/gate/update", "{" + (parts + [#""daily":false"#, #""looking":false"#]).joined(separator: ",") + "}")
    }

    @Test("the offer on screen is signed so that the gate accepts it, and is then followed")
    func approves() async throws {
        let t = try Self()
        try await t.approve()
        #expect(t.gate.accepted == ["stack_update:install"])
        #expect(t.model.watch.isFollowing)
        #expect(t.model.note == nil)
    }

    @Test("any other version, purpose, target, end or offer never reaches Face ID", arguments: [
        "another version", "another base", "another end", "another offer", "another action", "one more field", "another target",
        "another purpose",
    ])
    func different(_ tampering: String) async throws {
        let t = try Self()
        var change = SettingsTestGate.Change(target: "stack_update:install", payload: Self.payload)
        let three = String(repeating: "3", count: 40)
        func put(_ new: String, for old: String) { change.payload = change.payload.replacingOccurrences(of: old, with: new) }
        switch tampering {
        case "another version": put(three, for: UpdateAnswers.new)
        case "another base": put(three, for: UpdateAnswers.old)
        case "another end": put("2027-05-01T10:30:00.000Z", for: UpdateAnswers.ends)
        case "another offer": put(String(repeating: "R", count: 43), for: UpdateAnswers.offerId)
        case "another action": put("update.remove", for: "update.install")
        case "one more field": put(#"{"force":true,"action""#, for: #"{"action""#)
        case "another target": change.target = "stack_update:remove"
        default: change.purpose = "manifest.pin"
        }
        t.gate.prepares("/api/gate/update/prepare", change)
        try await t.approve()
        #expect(t.signer.signCount == 0)
        #expect(!t.model.watch.isFollowing)
        #expect(!t.gate.asked.contains("POST /api/gate/update/complete"))
        #expect(t.model.note?.text.contains("nothing was signed") == true)
    }

    @Test("an offer that just came, or turned into another one, can't be installed by a tap meant for something else")
    func pause() async throws {
        let t = try Self(pause: .milliseconds(400))
        try await t.approve()
        #expect(t.signer.signCount == 0)
        #expect(await waitUntil { t.model.canInstall })
        // The same offer read again was on screen all the time.
        await t.model.read()
        #expect(t.model.canInstall)
        let another = UpdateAnswers.offer.replacingOccurrences(of: UpdateAnswers.new, with: String(repeating: "3", count: 40))
        t.answers(UpdateAnswers.looked, another)
        try await t.approve()
        #expect(t.signer.signCount == 0)
        #expect(await waitUntil { t.model.canInstall })
        // Its button was away while the Mac could not install.
        t.answers(UpdateAnswers.looked, another, #""blocked":"disk_full""#)
        await t.model.read()
        t.answers(UpdateAnswers.looked, another)
        await t.model.read()
        #expect(!t.model.canInstall)
    }

    @Test("an offer that ran out is not signed")
    func ranOut() async throws {
        let t = try Self()
        t.clock.now = Date(timeIntervalSince1970: 1_777_629_600 + 1800)
        try await t.approve()
        #expect(t.gate.asked == ["GET /api/gate/update"])
    }

    @Test("a Face ID that was cancelled installs nothing and is no problem")
    func cancelled() async throws {
        let t = try Self()
        t.signer.failNextSign(with: .cancelled)
        try await t.approve()
        #expect(t.model.note == UpdateModel.Note(text: "Not approved. Nothing was installed.", isProblem: false))
        #expect(!t.model.watch.isFollowing)
    }

    @Test("an approval without an answer is followed, and never called installed or failed")
    func noAnswer() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/update/complete") { _ in throw URLError(.networkConnectionLost) }
        try await t.approve()
        #expect(t.model.watch == .asked(at: t.clock.now, isSure: false, lastAt: nil))
        #expect(t.model.note == nil)
        t.answers()
        t.clock.now += 91
        await t.model.read()
        #expect(t.model.watch == .notStarted)
    }

    @Test("eido being away while it restarts is not an error, and the end shows once it is back")
    func restarts() async throws {
        let t = try Self()
        try await t.approve()
        t.answers(UpdateAnswers.run("stopping"))
        await t.model.read()
        t.gate.answers("GET /api/gate/update", 502, "bad gateway")
        await t.model.read()
        #expect(t.model.watch.isFollowing)
        #expect(t.model.awaySince == t.clock.now)
        #expect(t.model.title == "eido is updating")
        #expect(t.model.wait(after: 100) == .seconds(10), "it goes on asking")
        t.answers(UpdateAnswers.last("installed"))
        await t.model.read()
        #expect(t.model.awaySince == nil)
        #expect(t.model.ending?.result == "installed")
        #expect(t.gate.asked.last == "POST /api/gate/update/seen")
        #expect(t.changes.value == 1)
    }

    @Test("an update that went back says so in the Mac's words, before the Mac is told it was read")
    func wentBack() async throws {
        let t = try Self()
        try await t.approve()
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page(problems: [
            SetupAnswers.problem("updates.last", "went-back", "warn", says: "It did not work, so eido went back."),
        ]))
        t.answers(UpdateAnswers.last("went_back"))
        await t.model.read()
        let last = try #require(t.model.ending)
        #expect(t.model.problem(of: last)?.says == "It did not work, so eido went back.")
        let asked = t.gate.asked
        let words = try #require(asked.firstIndex(of: "GET /api/gate/setup"))
        #expect(asked.firstIndex(of: "POST /api/gate/update/seen").map { $0 > words } == true)
    }

    @Test("without the Mac's words an ending still says what it was, and the words are asked for again")
    func noWords() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page())
        t.answers(UpdateAnswers.last("stuck"))
        await t.model.read()
        #expect(UpdateWords.ending("stuck") == "The last update did not finish")
        #expect(t.model.wait(after: 0) == .seconds(3))
        for _ in 0..<5 { await t.model.read() }
        #expect(t.gate.asked.filter { $0 == "GET /api/gate/setup" }.count == 4)
        #expect(t.gate.asked.filter { $0 == "POST /api/gate/update/seen" }.count == 1)
        #expect(t.model.wait(after: 0) == nil)
    }

    @Test("why the Mac can't install comes from its own checks, by the updater's code")
    func blocked() async throws {
        let t = try Self()
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page(problems: [
            SetupAnswers.problem("updates.install", "disk-full", "warn", says: "Too little room."),
        ]))
        t.answers(UpdateAnswers.looked, #""blocked":"disk_full""#)
        await t.model.read()
        #expect(t.model.problem(blocking: "disk_full")?.says == "Too little room.")
        #expect(t.model.problem(blocking: "split_plane") == nil)
    }

    @Test("a refusal to look is said, in the Mac's words")
    func look() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/update/look", 503, #"{"code":"busy","message":"an update or a restart is running"}"#)
        await t.model.look()
        #expect(t.model.note == UpdateModel.Note(text: "Not done: an update or a restart is running.", isProblem: true))
        #expect(t.model.round == 1)
    }

    @Test("a look right after another one says so, since the Mac does not ask again that soon")
    func lookedJustNow() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/update/look", UpdateAnswers.answer(UpdateAnswers.looked))
        await t.model.look()
        #expect(t.model.note == UpdateModel.Note(
            text: "eido looked less than a minute ago. Try again in a minute.", isProblem: false))
        t.gate.answers("POST /api/gate/update/look", #"{"daily":false,"looking":true}"#)
        await t.model.look()
        #expect(t.model.note == nil)
    }

    @Test("an approval that came too late says that nothing was installed, and the offer is read again")
    func stale() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/update/complete", 409, #"{"code":"stale","message":"that approval is over"}"#)
        try await t.approve()
        #expect(t.model.note?.text.contains("Nothing was installed") == true)
        #expect(!t.model.watch.isFollowing)
        #expect(t.model.round == 1)
    }

    /// The same bytes the gate signs over. The values were worked out apart from the app: SHA-256 with
    /// Python's hashlib over the canonical payload, then over the tagged array, as base64url.
    @Test("an update's payload and challenge are hashed as the gate hashes them")
    func challenge() {
        let hash = ApprovalChallenge.hash(of: Self.payload)
        #expect(hash == "becfadaafeeffd457c01980072fdb7d8846b9f2303fdd49bbdd8c88bd68f6134")
        #expect(ApprovalChallenge.control(
            purpose: "policy.set", target: "stack_update:install", id: "change-7", payloadHash: hash,
            nonce: String(repeating: "N", count: 43)) == "YW-kQIxRzTOkwEc8ckz5T7lleD8ZahFLfVbmGQTCZ_4")
    }
}
