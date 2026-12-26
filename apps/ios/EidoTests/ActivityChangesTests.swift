import Foundation
import Testing

@testable import Eido

/// Answers each path from a table and records the bodies sent.
private final class ActivityFakeGate: @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [String: (Int, String)] = [:]

    /// `path` without `/api/gate/`. A path with no answer is one the Mac never replies to.
    func set(_ path: String, _ status: Int, _ body: String) { lock.withLock { answers["/api/gate/" + path] = (status, body) } }

    lazy var transport = FakeTransport { [self] request in
        guard let (status, body) = lock.withLock({ answers[request.url?.path ?? ""] }) else { throw URLError(.timedOut) }
        return (status, Data(body.utf8))
    }

    static func refusal(_ code: String) -> String { #"{"error":{"code":"\#(code)","message":"No."}}"# }
}

@MainActor
struct ActivityChangesTests {
    private let gate = ActivityFakeGate()
    private let reads = Counter()
    private let checks = Counter()
    private let changes: ActivityChanges

    private init() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let reads = reads
        let checks = checks
        changes = ActivityChanges(
            gate: GateClient(api: APIClient(origin: origin, transport: gate.transport)), askAgain: .zero,
            changed: { reads.increment() }, refused: { checks.increment(); return true })
    }

    private func sent() -> [String] {
        gate.transport.requests.map { request in
            "\(request.httpMethod ?? "") \(request.url?.path ?? "") \(String(decoding: request.httpBody ?? Data(), as: UTF8.self))"
        }
    }

    private static let gone = #"{"items":[]}"#
    private static let listed =
        #"{"items":[{"id":"a","kind":"email.send","party":"eido","outcome":"unknown","code":"outcome_unknown","at":"2026-05-01T10:00:00.000Z"}]}"#

    @Test("undo is sent once for that change, and everything reads again")
    func undo() async throws {
        let t = try Self()
        t.gate.set("executions/undo", 200, #"{"items":[{"id":"a","outcome":"undone"}]}"#)
        await t.changes.undo("a")
        #expect(t.sent() == [#"POST /api/gate/executions/undo {"ids":["a"]}"#])
        #expect(t.changes.notes["a"] == ActivityNote(text: "Undone."))
        #expect(t.reads.value == 1)
    }

    @Test("an undo that got no answer, or one the gate can't vouch for, is not called failed", arguments: [nil, 503] as [Int?])
    func undoUnknown(status: Int?) async throws {
        let t = try Self()
        if let status { t.gate.set("executions/undo", status, ActivityFakeGate.refusal("unavailable")) }
        await t.changes.undo("a")
        #expect(t.changes.notes["a"]?.text == "It is not known whether this was undone. Check the app it changed.")
        #expect(t.gate.transport.requests.count == 1)
    }

    @Test("an answer about another change confirms nothing")
    func otherAnswer() async throws {
        let t = try Self()
        t.gate.set("executions/undo", 200, #"{"items":[{"id":"b","outcome":"undone"}]}"#)
        await t.changes.undo("a")
        #expect(t.changes.notes["a"]?.isProblem == true)
    }

    @Test("trying again says how it ended this time", arguments: [
        ("executed", false, true), ("refused", true, false), ("failed", true, false), ("unknown", true, false),
        ("a_new_ending", true, false),
    ])
    func tryAgain(execution: String, isProblem: Bool, isSettled: Bool) async throws {
        let t = try Self()
        t.gate.set("executions/a/retry", 200, #"{"id":"a","execution":"\#(execution)"}"#)
        await t.changes.tryAgain("a")
        #expect(t.changes.notes["a"]?.isProblem == isProblem)
        #expect(t.changes.settled.contains("a") == isSettled)
    }

    @Test("a try the settings no longer allow says to ask again")
    func tierChanged() async throws {
        let t = try Self()
        t.gate.set("executions/a/retry", 409, ActivityFakeGate.refusal("tier_changed"))
        await t.changes.tryAgain("a")
        #expect(t.changes.notes["a"]?.text
            == "Not tried again. Your settings no longer let this run without asking. Ask for it again, then approve it.")
        t.gate.set("executions/a/retry", 409, ActivityFakeGate.refusal("already_decided"))
        await t.changes.tryAgain("a")
        #expect(t.changes.notes["a"]?.text == "Not tried again. It is no longer waiting to run.")
    }

    @Test("a try that failed on the Mac's side may have run, whatever the answer calls it", arguments: [
        (500, "No answer came back, so it is not known whether it ran. It never runs twice."),
        (400, "Your Mac could not run it."),
    ])
    func tryAgainUnclear(status: Int, words: String) async throws {
        let t = try Self()
        t.gate.set("executions/a/retry", status, ActivityFakeGate.refusal("already_decided"))
        await t.changes.tryAgain("a")
        #expect(t.changes.notes["a"]?.text == words)
    }

    private static let email =
        #"{"args":{"body":"Yes.","subject":"Slip 22","to":["office@example.com"]},"connector":"gmail","kind":"email.send"}"#
    private static let otherEmail = email.replacingOccurrences(of: "office@example.com", with: "eve@example.org")

    /// The altered change on screen, of which `email` was approved.
    private static func copy(cut: Bool = false) -> AlteredCopy {
        AlteredCopy(ActivityAltered(
            id: "a", kind: "email.send", approvedAt: "2026-05-01T09:00:00.000Z", stoppedAt: "2026-05-01T10:00:00.000Z",
            approved: ActivityAltered.Payload(payload: cut ? String(email.prefix(30)) : email, cut: cut),
            became: ActivityAltered.Payload(payload: otherEmail, cut: false), resend: "available", next: nil))
    }

    private static func prepared(_ payload: String) throws -> String {
        let quoted = String(decoding: try JSONEncoder().encode(payload), as: UTF8.self)
        return """
            {"intentId":"b","kind":"email.send","party":"eido","origin":"reactive","state":"pending","payload":\(quoted),
            "payloadHash":"\(ApprovalChallenge.hash(of: payload))","nonce":"n","documentIds":[],"confirm":"passkey"}
            """
    }

    @Test("a new proposal that failed on the Mac's side may be there")
    func againUnclear() async throws {
        let t = try Self()
        t.gate.set("executions/a/altered/resend", 500, ActivityFakeGate.refusal("internal"))
        #expect(await t.changes.again(Self.copy()) == nil)
        #expect(t.changes.notes["a"]?.text
            == "No answer came back, so it is not known whether a new one was made. Look in Waiting for you. Nothing was sent.")
    }

    @Test("the owner's answer is sent as it was given")
    func answers() async throws {
        let t = try Self()
        t.gate.set("executions/a/resolve", 200, #"{"id":"a","state":"executed"}"#)
        await t.changes.say("a", happened: true)
        #expect(t.sent() == [#"POST /api/gate/executions/a/resolve {"happened":true}"#])
        #expect(t.changes.settled == ["a"])
    }

    @Test("when the reply to an answer is lost, the list says whether it was saved")
    func lostAnswer() async throws {
        let t = try Self()
        t.gate.set("executions/not-run", 200, Self.gone)
        await t.changes.say("a", happened: false)
        #expect(t.changes.settled == ["a"])

        let open = try Self()
        open.gate.set("executions/not-run", 200, Self.listed)
        await open.changes.say("a", happened: false)
        #expect(open.changes.settled.isEmpty)
        #expect(open.changes.notes["a"]?.text == "Your answer does not show as saved. Try again.")

        let offline = try Self()
        await offline.changes.say("a", happened: false)
        #expect(offline.changes.settled.isEmpty)
        #expect(offline.changes.notes["a"]?.text
            == "Can't reach your Mac, so it is not known whether your answer was saved.")
    }

    @Test("discarding says that it did not happen, and that nothing was sent")
    func discard() async throws {
        let t = try Self()
        t.gate.set("executions/a/altered/discard", 200, #"{"id":"a","discarded":true}"#)
        await t.changes.discard("a", kind: "email.send")
        #expect(t.sent() == ["POST /api/gate/executions/a/altered/discard {}"])
        #expect(t.changes.notes["a"] == ActivityNote(text: "Discarded. Nothing was sent."))
        #expect(t.changes.settled == ["a"])
    }

    @Test("the approved copy comes back as a new proposal, and a lost reply is not sent twice")
    func again() async throws {
        let t = try Self()
        t.gate.set("executions/a/altered/resend", 200, try Self.prepared(Self.email))
        #expect(await t.changes.again(Self.copy()) == "b")
        #expect(t.sent() == ["POST /api/gate/executions/a/altered/resend {}"])

        let lost = try Self()
        #expect(await lost.changes.again(Self.copy()) == nil)
        #expect(lost.changes.notes["a"]?.isProblem == true)
        #expect(lost.gate.transport.requests.count == 1)
    }

    @Test("a proposal that is not the approved text on screen is not opened", arguments: [false, true])
    func againOther(cut: Bool) async throws {
        let t = try Self()
        t.gate.set("executions/a/altered/resend", 200, try Self.prepared(Self.otherEmail))
        // Of a long one only the start is on screen, and this one starts the same.
        #expect(await t.changes.again(Self.copy(cut: cut)) == (cut ? "b" : nil))
        #expect(t.changes.notes["a"]?.text == (cut ? nil : "It is not what you approved. Nothing was sent."))

        let changed = try Self()
        changed.gate.set(
            "executions/a/altered/resend", 200,
            try Self.prepared(Self.email).replacingOccurrences(of: "email.send\\\"", with: "email.trash\\\""))
        #expect(await changed.changes.again(Self.copy(cut: cut)) == nil)
        #expect(changed.changes.notes["a"]?.text == "It is not what you approved. Nothing was sent.")
    }

    @Test("what the owner's rules forbid now says so", arguments: ["retry", "altered/resend"])
    func forbidden(action: String) async throws {
        let t = try Self()
        t.gate.set("executions/a/\(action)", 403, ActivityFakeGate.refusal("forbidden"))
        if action == "retry" { await t.changes.tryAgain("a") } else { _ = await t.changes.again(Self.copy()) }
        #expect(t.changes.notes["a"]?.text == "Your rules do not allow this now. Nothing was sent.")
        // The session is fine, so it is not asked about.
        #expect(t.checks.value == 0)
    }

    @Test("a refused session is checked, and nothing claims to have happened")
    func refused() async throws {
        let t = try Self()
        t.gate.set("executions/a/resolve", 401, ActivityFakeGate.refusal("unauthenticated"))
        await t.changes.say("a", happened: true)
        #expect(t.checks.value == 1)
        #expect(t.changes.settled.isEmpty)
    }

    // MARK: One change

    private func story(_ history: String, notRun: String = Self.gone) async throws -> ActivityStory {
        gate.set("approvals/a/history", 200, #"{"intentId":"a","entries":[\#(history)]}"#)
        gate.set("executions/not-run", 200, notRun)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let api = APIClient(origin: origin, transport: gate.transport)
        return try await ActivityStoryReader(gate: GateClient(api: api), core: CoreClient(api: api)).read("a")
    }

    private static func step(_ to: String, _ actor: String = "executor", reason: String? = nil) -> String {
        let why = reason.map { #","reason":"\#($0)""# } ?? ""
        return #"{"at":"2026-05-01T10:00:00.000Z","from":"approved","to":"\#(to)","actor":"\#(actor)"\#(why)}"#
    }

    @Test("a finished change finds its own row on a later page, with its undo")
    func finished() async throws {
        let t = try Self()
        t.gate.set("audit", 200, """
            {"entries":[{"seq":9,"ts":"2026-05-02T10:00:00.000Z","actor":"executor","displayActor":"auto","undo":"none",
            "action":"execute","target":"b","detailHash":"h"},
            {"seq":4,"ts":"2026-05-01T10:00:00.000Z","actor":"executor","displayActor":"you","undo":"available",
            "action":"execute","target":"a","detailHash":"h","description":"Moved a file to eido's trash"}]}
            """)
        let story = try await t.story(Self.step("executed"))
        #expect(story.ending == .done)
        #expect(story.canUndo)
        #expect(story.name == "Moved a file to eido's trash")
    }

    @Test("an altered change whose copy is missing or wrong still says that it was altered", arguments: [
        (404, #"{"error":{"code":"not_found","message":"No."}}"#),
        (409, #"{"error":{"code":"already_decided","message":"No."}}"#),
        (200, #"{"id":"b","kind":"email.send","stoppedAt":"2026-05-01T10:00:00.000Z","became":{"payload":"x","cut":false},"resend":"no_copy"}"#),
        (500, ""),
    ])
    func alteredWithoutCopy(status: Int, body: String) async throws {
        let t = try Self()
        t.gate.set("executions/a/altered", status, body)
        let story = try await t.story(
            Self.step("failed", reason: "hash_mismatch"),
            notRun: #"{"items":[{"id":"a","kind":"email.send","party":"eido","outcome":"failed","code":"hash_mismatch","at":"2026-05-01T10:00:00.000Z"}]}"#)
        #expect(story.ending == .altered)
        #expect(story.copy == nil)
    }

    @Test("an altered change is named by what was approved, and never by what it became")
    func alteredName() async throws {
        let stopped =
            #"{"items":[{"id":"a","kind":"email.send","party":"eido","outcome":"failed","code":"hash_mismatch","at":"2026-05-01T10:00:00.000Z"}]}"#
        let became = String(decoding: try JSONEncoder().encode(Self.otherEmail), as: UTF8.self)
        let approved = String(decoding: try JSONEncoder().encode(Self.email), as: UTF8.self)
        let rest = #""id":"a","kind":"email.send","stoppedAt":"2026-05-01T10:00:00.000Z","became":{"payload":\#(became),"cut":false}"#

        let known = try Self()
        known.gate.set("executions/a/altered", 200, #"{\#(rest),"resend":"available","approved":{"payload":\#(approved),"cut":false}}"#)
        #expect(try await known.story(Self.step("failed", reason: "hash_mismatch"), notRun: stopped).name
            == "Email to office@example.com")

        let unknown = try Self()
        unknown.gate.set("executions/a/altered", 200, #"{\#(rest),"resend":"no_copy"}"#)
        let story = try await unknown.story(Self.step("failed", reason: "hash_mismatch"), notRun: stopped)
        #expect(story.name == ActivityWords.kind("email.send"))
        #expect(story.copy?.altered.canResend == false)
    }

    @Test("where a change stands comes from its last step", arguments: [
        ("rejected", "approver", nil as String?, ActivityStory.Ending.turnedDown, "You said no"),
        ("rejected", "approver", "wrong_time", .turnedDown, "You said no: wrong time"),
        ("rejected", "gate", "todo_completed", .turnedDown, "Already done in Things, so eido let it go"),
        ("failed", "approver", "owner_resolved_not_happened", .failed, "You said that it did not go through"),
        ("rejected", "gate", "closed", .turnedDown, "Your rules no longer let this be done, so eido let it go"),
        ("pending", "policy", nil, .waiting, "Asked for your approval"),
    ])
    func endings(to: String, actor: String, reason: String?, ending: ActivityStory.Ending, words: String) async throws {
        let t = try Self()
        let story = try await t.story(Self.step(to, actor, reason: reason))
        #expect(story.ending == ending)
        #expect(story.lastStep == words)
    }

    @Test("letting go of an altered change is not told as an answer about one that ran")
    func discarded() async throws {
        let t = try Self()
        let story = try await t.story(
            Self.step("failed", reason: "hash_mismatch") + ","
                + Self.step("failed", "approver", reason: "altered_discarded"))
        #expect(story.lastStep == "You discarded it")
    }
}
