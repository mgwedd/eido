import Foundation
import Testing

@testable import Eido

/// A gate that answers what a test tells it to, and keeps what it was asked. Errors have the shape
/// the real gate sends: the code at the top of the body.
final class ApprovalScriptGate: @unchecked Sendable {
    struct Prepared: Sendable {
        var id = "intent-1"
        var kind = "email.send"
        var payload = ApprovalScriptGate.mail("a@example.com")
        var injected = false
        /// What the gate takes for this one. Nil: it does not say.
        var confirm: String?
        /// What the gate says beside the payload, as JSON.
        var about: String?
        /// The sentences of the gate's that warn.
        var warnings: [String]?
    }

    static func mail(_ to: String) -> String {
        #"{"args":{"body":"Hi","subject":"Slides","to":["\#(to)"]},"kind":"email.send"}"#
    }

    /// The hash of the email that `forward` passes on.
    static let sha = String(repeating: "cd", count: 32)
    static let forward =
        #"{"args":{"messageId":"m-1","messageSha256":"\#(sha)","to":["a@example.com"]},"kind":"email.forward"}"#

    static func todo(_ title: String) -> String { #"{"args":{"title":"\#(title)"},"kind":"things.add_todo"}"# }

    private let lock = NSLock()
    private var prepared: [String: Prepared] = ["intent-1": Prepared()]
    private var prepareFails: (status: Int, code: String)?
    private var decision: (status: Int, body: String) = (200, "")
    private var isDown = false
    private var decisionIsLost = false
    private var original: (status: Int, body: String) = (503, "{}")
    private var waiting: String?
    private var _nonces = 0
    private var sort: (status: Int, body: String) = (503, "{}")
    private var senderPage = ""

    /// What the gate reads from the list of an `email.sort`, and the next page of its senders.
    func answerSort(_ status: Int, _ body: String, next: String = "") {
        lock.withLock {
            sort = (status, body)
            senderPage = next
        }
    }

    /// What the list answers with, each as its id and the id it was edited from. Unset, it can't be read.
    func waits(_ items: [(id: String, editedFrom: String?)]) {
        let rows = items.map { item in
            let edited = item.editedFrom.map { #","editedFrom":"\#($0)""# } ?? ""
            return #"{"id":"\#(item.id)","kind":"things.add_todo","origin":"task","createdAt":"2026-10-20T09:00:00Z","batchEligible":true\#(edited)}"#
        }
        lock.withLock { waiting = #"{"intents":[\#(rows.joined(separator: ","))]}"# }
    }

    func put(_ item: Prepared) { lock.withLock { prepared[item.id] = item } }
    func failPrepare(_ status: Int?, _ code: String = "") { lock.withLock { prepareFails = status.map { ($0, code) } } }
    func answerDecision(_ status: Int, _ body: String) { lock.withLock { decision = (status, body) } }
    /// What core has of the email behind a reply or a forward.
    func answerOriginal(_ status: Int, _ body: String) { lock.withLock { original = (status, body) } }
    func loseDecision() { lock.withLock { decisionIsLost = true } }
    func goDown(_ down: Bool = true) { lock.withLock { isDown = down } }

    lazy var transport = FakeTransport { [self] request in try lock.withLock { try handle(request) } }

    /// How many times each kind of request came.
    func count(_ action: String) -> Int { transport.requests.filter { $0.url?.lastPathComponent == action }.count }

    func bodies(_ action: String) -> [[String: Any]] {
        transport.requests.filter { $0.url?.lastPathComponent == action }.compactMap { request in
            request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        }
    }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        guard !isDown else { throw URLError(.notConnectedToInternet) }
        let parts = (request.url?.path ?? "").split(separator: "/").map(String.init)
        if parts.last == "decision" || parts.last == "tap" {
            guard !decisionIsLost else { throw URLError(.networkConnectionLost) }
            return (decision.status, Data(decision.body.utf8))
        }
        if parts == ["api", "gate", "approvals"], let waiting { return (200, Data(waiting.utf8)) }
        if parts.last == "senders" { return (200, Data(senderPage.utf8)) }
        if parts.dropLast() == ["api", "gate", "mail", "sort"] { return (sort.status, Data(sort.body.utf8)) }
        if parts.last == "thread" { return (original.status, Data(original.body.utf8)) }
        guard parts.last == "nonce", parts.count == 5 else { return (404, Data()) }
        if let failure = prepareFails {
            return (failure.status, Data(#"{"code":"\#(failure.code)","message":"No."}"#.utf8))
        }
        guard let item = prepared[parts[3]] else { return (404, Data(#"{"code":"not_found","message":"No."}"#.utf8)) }
        _nonces += 1
        var body: [String: Any] = [
            "intentId": item.id, "kind": item.kind, "party": "eido", "origin": "task", "state": "pending", "payload": item.payload,
            "payloadHash": ApprovalFixture.hash(item.payload), "nonce": "nonce-\(_nonces)", "documentIds": [String](),
        ]
        if item.injected { body["injection"] = ["reasons": ["hidden-characters"]] }
        if let confirm = item.confirm { body["confirm"] = confirm }
        if let warnings = item.warnings { body["warnings"] = warnings }
        if let about = item.about { body["about"] = try JSONSerialization.jsonObject(with: Data(about.utf8)) }
        return (200, try JSONSerialization.data(withJSONObject: body))
    }
}

@MainActor
struct ApprovalModelTests {
    private let gate = ApprovalScriptGate()
    private let signer = SoftwareSigner(hasKey: true)
    private let changes = Counter()
    private let model: ApprovalModel
    private let approver: Approver

    private init(pause: Duration = .zero) throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let api = APIClient(origin: origin, transport: gate.transport)
        let approver = Approver(
            gate: GateClient(api: api),
            signer: OwnerSigner(signer: signer, origin: origin))
        self.approver = approver
        let changes = changes
        model = ApprovalModel(
            intentId: "intent-1", approver: approver, changed: { changes.increment() }, refused: { false },
            original: { id in try await ApprovalReads.original(id, core: CoreClient(api: api)) },
            sort: { id in try await ApprovalReads.sort(id, gate: api) },
            senders: { id, group, offset in try await ApprovalReads.senders(id, group: group, offset: offset, gate: api) },
            clock: { ApprovalFixture.clock }, pause: pause)
    }

    private static let approved = #"{"intentId":"intent-1","state":"approved","execution":"executed"}"#

    @Test("opening prepares once, however often the screen comes back")
    func opensOnce() async throws {
        let t = try Self()
        await t.model.open()
        await t.model.open()
        #expect(t.gate.count("nonce") == 1)
        #expect(t.model.canApprove)
        #expect(t.model.content?.message?.people.first?.address == "a@example.com")
    }

    @Test("a field card that can't be read is still turned down from the foot")
    func unreadableField() async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(
            kind: "confirm.field", payload: #"{"args":{"field":"party"},"kind":"confirm.field"}"#))
        await t.model.open()
        #expect(t.model.step == .ready)
        #expect(t.model.isUnreadableField)
        #expect(t.model.canTurnDown)
        #expect(t.model.isPressable)
    }

    @Test("approving signs once and says how it ended")
    func approves() async throws {
        let t = try Self()
        t.gate.answerDecision(200, Self.approved)
        await t.model.open()
        await t.model.approve()
        #expect(t.model.step == .decided(ApprovalOutcome(state: .done, text: "Sent.")))
        #expect(t.gate.bodies("decision").first?["nonce"] as? String == "nonce-1")
        #expect(t.changes.value == 1)
        // It is over: a second press does nothing.
        await t.model.approve()
        #expect(t.gate.count("decision") == 1)
        #expect(t.signer.signCount == 1)
    }

    private static func cancelling(about: String?) -> ApprovalScriptGate.Prepared {
        ApprovalScriptGate.Prepared(
            kind: "calendar.delete", payload: #"{"args":{"eventUid":"uid-1"},"kind":"calendar.delete"}"#, about: about)
    }

    @Test("Approve waits until the gate can say which event it is, and turning it down does not")
    func held() async throws {
        let t = try Self()
        t.gate.put(Self.cancelling(about: #"{"version":1,"missing":{"text":"eido can't read this event right now.","waits":true}}"#))
        await t.model.open()
        #expect(t.model.facts?.held == "eido can't read this event right now.")
        #expect(!t.model.canApprove)
        #expect(t.model.canTurnDown)
        await t.model.approve()
        #expect(t.signer.signCount == 0)

        t.gate.put(Self.cancelling(about: ApprovalFactsTests.cancelled))
        await t.model.reload()
        #expect(t.model.canApprove)
        #expect(t.model.notice == nil)
        #expect(t.model.version == 2, "what is new on screen starts from the top")
    }

    @Test("when the gate says something else of the same proposal, it has to be read again")
    func toldAnew() async throws {
        let t = try Self()
        t.gate.put(Self.cancelling(about: ApprovalFactsTests.cancelled))
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        t.gate.put(Self.cancelling(about: ApprovalFactsTests.cancelled.replacingOccurrences(of: "kai@", with: "rosa@")))
        await t.model.approve()
        #expect(t.model.facts?.guests == ["ada@example.com", "rosa@example.org"])
        #expect(t.model.notice?.text == "What eido has on this changed. Read it again before you approve.")
    }

    @Test("a flag that the gate has raised since has it read again as well")
    func flaggedSince() async throws {
        let t = try Self()
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        t.gate.put(ApprovalScriptGate.Prepared(injected: true))
        await t.model.approve()
        #expect(t.model.version == 2)
        #expect(t.model.notice?.text == "What eido has on this changed. Read it again before you approve.")
    }

    @Test("a Face ID that was cancelled sends nothing and keeps the same preparation")
    func cancelled() async throws {
        let t = try Self()
        await t.model.open()
        t.signer.failNextSign(with: .cancelled)
        await t.model.approve()
        #expect(t.model.notice == ApprovalModel.Notice(text: "Nothing was approved.", isProblem: false))
        #expect(t.model.canApprove)
        #expect(t.gate.count("nonce") == 1)
        #expect(t.gate.count("decision") == 0)
    }

    @Test("a refused approval prepares again and says nothing was approved")
    func refused() async throws {
        let t = try Self()
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        await t.model.approve()
        #expect(t.gate.count("nonce") == 2)
        #expect(t.model.step == .ready)
        #expect(t.model.canApprove)
        #expect(t.model.notice?.text == "eido refused this. Nothing was approved.")
        #expect(t.model.approval?.prepared.nonce == "nonce-2")
        #expect(t.model.version == 1)
    }

    @Test("another payload after a refusal is shown from the top, with a warning")
    func changedWhileReading() async throws {
        let t = try Self()
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        t.gate.put(ApprovalScriptGate.Prepared(payload: ApprovalScriptGate.mail("b@example.com")))
        await t.model.approve()
        #expect(t.model.content?.message?.people.map(\.address) == ["b@example.com"])
        #expect(t.model.version == 2)
        #expect(t.model.notice?.text == "This changed while you were reading. Read it again before you approve.")
    }

    @Test("a proposal the gate took back at the press says why, and not only that it is over")
    func takenBack() async throws {
        let t = try Self()
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        t.gate.failPrepare(409, "already_decided")
        await t.model.approve()
        #expect(t.model.step == .gone(.alreadyDecided))
        #expect(t.model.notice?.text == "eido refused this. Nothing was approved.")
    }

    @Test("a refusal that can't be followed by a fresh preparation can't be approved again")
    func spent() async throws {
        let t = try Self()
        t.gate.answerDecision(403, #"{"code":"verification_failed","message":"No."}"#)
        await t.model.open()
        t.gate.failPrepare(500, "unavailable")
        await t.model.approve()
        #expect(t.model.isSpent)
        #expect(!t.model.canApprove)
        t.gate.failPrepare(nil)
        await t.model.reload()
        #expect(t.model.canApprove)
    }

    @Test("an approval with no answer is not retried and is not called approved or refused")
    func unconfirmed() async throws {
        let t = try Self()
        t.gate.loseDecision()
        await t.model.open()
        await t.model.approve()
        guard case .unconfirmed(let text) = t.model.step else {
            Issue.record("the step is \(t.model.step)")
            return
        }
        #expect(text.contains("may or may not be approved"))
        #expect(t.gate.count("decision") == 1)
        #expect(!t.model.canApprove)
        // Checking again finds that it was taken after all.
        t.gate.failPrepare(409, "already_decided")
        await t.model.reload()
        #expect(t.model.step == .gone(.alreadyDecided))
    }

    @Test("a proposal decided elsewhere is over", arguments: [
        (404, "not_found", ApprovalProblem.notFound), (409, "already_decided", .alreadyDecided),
    ])
    func gone(status: Int, code: String, problem: ApprovalProblem) async throws {
        let t = try Self()
        t.gate.failPrepare(status, code)
        await t.model.open()
        #expect(t.model.step == .gone(problem))
        #expect(!t.model.canTurnDown)
    }

    @Test("a proposal that left the waiting list while it was read is checked with the gate")
    func recheck() async throws {
        let t = try Self()
        await t.model.open()
        t.gate.failPrepare(409, "already_decided")
        await t.model.recheck()
        #expect(t.model.step == .gone(.alreadyDecided))
    }

    @Test("a payload that can't be shown has no Approve and can still be turned down")
    func unshowable() async throws {
        let t = try Self()
        let payload = #"{"args":{"subject":"No text and nobody"},"kind":"email.send"}"#
        t.gate.put(ApprovalScriptGate.Prepared(payload: payload))
        await t.model.open()
        #expect(t.model.step == .blocked(.unreadable))
        #expect(!t.model.canApprove)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        t.gate.answerDecision(200, #"{"intentId":"intent-1","state":"rejected"}"#)
        await t.model.turnDown(.wrongContent)
        #expect(t.gate.bodies("decision").first?["reasonCode"] as? String == "wrong_content")
        #expect(t.model.step == .decided(ApprovalOutcome(state: .stopped, text: "Turned down. Nothing was sent.")))
    }

    @Test("with no answer from the Mac it can be read again")
    func offline() async throws {
        let t = try Self()
        t.gate.goDown()
        await t.model.open()
        #expect(t.model.step == .blocked(.offline))
        #expect(!t.model.canTurnDown)
        t.gate.goDown(false)
        await t.model.reload()
        #expect(t.model.canApprove)
    }

    @Test("turning down with no answer says it is not known")
    func turnDownLost() async throws {
        let t = try Self()
        t.gate.loseDecision()
        await t.model.open()
        await t.model.turnDown(nil)
        #expect(t.model.step == .unconfirmed("No answer came back, so this may or may not be turned down."))
        #expect(t.signer.signCount == 0)
        #expect(t.gate.count("decision") == 1)
    }

    @Test("turning down that failed on the Mac's side is not known either, and a refusal still waits")
    func turnDownUnclear() async throws {
        let t = try Self()
        await t.model.open()
        t.gate.answerDecision(400, #"{"error":{"code":"invalid_request","message":"No."}}"#)
        await t.model.turnDown(nil)
        #expect(t.model.step == .ready)
        t.gate.answerDecision(500, #"{"error":{"code":"internal","message":"No."}}"#)
        await t.model.turnDown(nil)
        #expect(t.model.step == .unconfirmed("No answer came back, so this may or may not be turned down."))
    }

    @Test("an edit shows the new proposal from the top, and approving it signs that one")
    func edited() async throws {
        let t = try Self()
        await t.model.open()
        let fresh = try ApprovalFixture.checked(
            "email.send", ApprovalScriptGate.mail("c@example.com"), id: "intent-2", nonce: "nonce-9")
        t.model.edited(fresh)
        #expect(t.model.notice?.text == "Edited. Read it again before you approve.")
        #expect(t.model.content?.message?.people.map(\.address) == ["c@example.com"])
        #expect(t.model.version == 2)
        #expect(t.signer.signCount == 0)
        t.gate.answerDecision(200, #"{"intentId":"intent-2","state":"approved","execution":"executed"}"#)
        await t.model.approve()
        #expect(t.gate.bodies("decision").first?["intentId"] as? String == "intent-2")
        #expect(t.gate.bodies("decision").first?["nonce"] as? String == "nonce-9")
    }

    private static let thread = #"""
    {"subject":"Plan","messages":[{"documentId":"\#(ApprovalScriptGate.sha)","sender":{"name":"Ada","address":"ada@example.com"},"date":null,"text":"The plan","textCut":false,"attachments":[],"signals":[]}]}
    """#

    @Test("a forward can't be approved before the email it passes on was read, and can be turned down")
    func forward() async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.forward", payload: ApprovalScriptGate.forward))
        await t.model.open()
        #expect(t.model.waitsForOriginal)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        await t.model.original?.refresh()
        #expect(t.model.original?.problem == .failed)
        #expect(!t.model.canApprove)
        #expect(t.model.canTurnDown)
        #expect(t.model.canEdit)

        t.gate.answerOriginal(200, Self.thread)
        await t.model.original?.refresh()
        #expect(t.model.original?.value?.text == "The plan")
        #expect(t.model.canApprove)
    }

    static let sorting =
        #"{"args":{"count":3,"groups":[{"change":{"read":true,"to":"archive"},"count":3,"name":"News"}],"listSha256":"x"},"connector":"gmail","kind":"email.sort"}"#

    nonisolated static func sorted(name: String = "News", connector: String = "gmail", senders: String? = nil) -> String {
        let listed = senders ?? #"[{"address":"a@example.com","count":2}]"#
        return #"{"intentId":"intent-1","connector":"\#(connector)","groups":[{"name":"\#(name)","count":3,"change":{"to":"archive","read":true},"senders":\#(listed),"senderCount":2,"starred":1}]}"#
    }

    @Test("clearing an inbox can be approved only once it says who the mail is from")
    func sortWaitsForSenders() async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.sort", payload: Self.sorting))
        await t.model.open()
        await t.model.sort?.refresh()
        #expect(t.model.sort?.problem == .failed)
        #expect(!t.model.canApprove)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        #expect(t.model.canTurnDown)

        t.gate.answerSort(200, Self.sorted())
        await t.model.sort?.refresh()
        #expect(t.model.canApprove)
        #expect(t.model.sort?.value?.groups.first?.senders.map(\.address) == ["a@example.com"])
    }

    @Test("senders of a list other than the one on screen never open Approve", arguments: [
        ApprovalModelTests.sorted(name: "Receipts"), ApprovalModelTests.sorted(connector: "proton"),
        ApprovalModelTests.sorted(senders: "[]"),
    ])
    func sortAboutSomethingElse(answer: String) async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.sort", payload: Self.sorting))
        t.gate.answerSort(200, answer)
        await t.model.open()
        await t.model.sort?.refresh()
        #expect(t.model.sort?.value == nil)
        #expect(!t.model.canApprove)
    }

    @Test("more senders are added under those on screen")
    func moreSenders() async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.sort", payload: Self.sorting))
        t.gate.answerSort(200, Self.sorted(), next: #"{"senders":[{"address":"","count":1}],"next":null}"#)
        await t.model.open()
        await t.model.sort?.refresh()
        await t.model.moreSenders(group: 0)
        let group = try #require(t.model.sort?.value?.groups.first)
        #expect(group.senders.map(ApprovalSort.line) == ["a@example.com \u{00B7} 2 emails", "No sender \u{00B7} 1 email"])
        let asked = t.gate.transport.requests.last?.url?.query
        #expect(asked == "group=0&offset=1")
    }

    @Test("the email a forward passes on has to be on screen for a moment before it can go")
    func forwardPause() async throws {
        let t = try Self(pause: .milliseconds(300))
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.forward", payload: ApprovalScriptGate.forward))
        t.gate.answerOriginal(200, Self.thread)
        await t.model.open()
        // The pause of the proposal itself is long over when its email comes.
        try await Task.sleep(for: .milliseconds(500))
        await t.model.original?.refresh()
        #expect(!t.model.waitsForOriginal)
        #expect(!t.model.canApprove)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        #expect(await waitUntil { t.model.canApprove })
        // Reading the same email once more changes nothing on screen.
        await t.model.original?.refresh()
        #expect(t.model.canApprove)
    }

    @Test("a forwarded email is said to go along and to be a copy nobody checked here")
    func originalWords() {
        #expect(ApprovalMessage.Original.Use.forwarded.title == "This email goes with it, with its attachments")
        #expect(ApprovalMessage.Original.Use.forwarded.standing
            == "This is eido's own copy of it, which this iPhone can't check against the one that is sent.")
        #expect(ApprovalMessage.Original.Use.answered.standing == "As eido has it on your Mac, not part of what you approve")
    }

    @Test("a tapped change that still runs is approved and not called done")
    func stillRunning() async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(
            kind: "things.add_todo", payload: ApprovalScriptGate.todo("Order rope"), confirm: "tap"))
        await t.model.open()
        t.gate.answerDecision(200, #"{"state":"approved","nudge":false,"items":[{"intentId":"intent-1","execution":"running"}]}"#)
        await t.model.approve()
        guard case .decided(let outcome) = t.model.step else {
            Issue.record("the step is \(t.model.step)")
            return
        }
        #expect(outcome.title == "Approved")
        #expect(outcome.text == "Approved and still running. If it does not finish, What eido did says so.")
        #expect(outcome.state == .done)
    }

    @Test("a reply is whole without the email it answers, so it does not wait for it")
    func reply() async throws {
        let t = try Self()
        let payload = ApprovalScriptGate.forward
            .replacingOccurrences(of: "email.forward", with: "email.reply")
            .replacingOccurrences(of: #""messageId""#, with: #""body":"Yes","replyAll":false,"messageId""#)
        t.gate.put(ApprovalScriptGate.Prepared(kind: "email.reply", payload: payload))
        await t.model.open()
        #expect(t.model.original != nil)
        #expect(t.model.canApprove)
    }

    @Test("a second quick tap on what was there before approves nothing")
    func pause() async throws {
        let t = try Self(pause: .seconds(600))
        await t.model.open()
        #expect(t.model.step == .ready)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        #expect(t.gate.count("decision") == 0)
        // Every button under it takes no press yet, Turn down and Edit too.
        #expect(!t.model.isPressable)
    }

    @Test("what comes up by itself stands for a second before it takes a press")
    func aSecond() {
        #expect(ApprovalPause.usual == .seconds(1))
    }

    @Test("approving opens by itself after the pause, and closes again when another payload comes")
    func pauseEnds() async throws {
        let t = try Self(pause: .milliseconds(200))
        await t.model.open()
        #expect(!t.model.canApprove)
        #expect(await waitUntil { t.model.canApprove })
        t.model.edited(try ApprovalFixture.checked("email.send", ApprovalScriptGate.mail("c@example.com"), id: "intent-2"))
        #expect(!t.model.canApprove)
        #expect(await waitUntil { t.model.canApprove })
    }

    @Test("a key that is gone can't be pressed again")
    func keyMissing() async throws {
        let t = try Self()
        await t.model.open()
        t.signer.failNextSign(with: .keyMissing)
        await t.model.approve()
        #expect(!t.model.canApprove)
        #expect(t.model.canTurnDown)
    }
}

struct WaitingQueueTests {
    static func item(
        _ id: String, minutesAgo: Double = 0, kind: String = "email.send", title: String? = nil, subtitle: String? = nil,
        batch: Bool? = nil, todo: String? = nil, flagged: Bool = false, from: String? = nil,
        event: WaitingItem.Event? = nil
    ) -> WaitingItem {
        let at = ApprovalFixture.clock.now.addingTimeInterval(-minutesAgo * 60)
        return WaitingItem(
            id: id, kind: kind, origin: "task", createdAt: at.formatted(.iso8601), editedFrom: nil, title: title,
            subtitle: subtitle, rationale: nil, rationaleFrom: from,
            injection: flagged ? InjectionFlag(reasons: ["fence-tag"]) : nil, batchEligible: batch, thingsTodoId: todo,
            event: event)
    }

    @Test("the oldest comes first, and Next goes on from where the owner was")
    func order() {
        let items = [Self.item("new", minutesAgo: 1), Self.item("old", minutesAgo: 90), Self.item("mid", minutesAgo: 30)]
        #expect(WaitingQueue.ordered(items).map(\.id) == ["old", "mid", "new"])
        #expect(WaitingQueue.next(after: "mid", in: items) == "new")
        #expect(WaitingQueue.next(after: "new", in: items) == "old")
        #expect(WaitingQueue.next(after: "gone", in: items) == "old")
        #expect(WaitingQueue.next(after: "only", in: [Self.item("only")]) == nil)
    }

    @Test("a row says what waits, what it does and for how long")
    func words() {
        let now = ApprovalFixture.clock.now
        let named = Self.item("a", minutesAgo: 150, kind: "things.add_todo", title: "Order rope")
        #expect(WaitingQueue.name(named, todo: nil) == "Order rope")
        #expect(WaitingQueue.detail(named, todo: nil, now: now) == "Things \u{00B7} Add a to-do \u{00B7} Waiting 2 h")
        let done = ApprovalTodo(id: "td-1", title: "Call the yard", status: "completed")
        let todo = Self.item("b", kind: "things.complete_todo", todo: "td-1")
        #expect(WaitingQueue.name(todo, todo: done) == "Call the yard")
        #expect(WaitingQueue.detail(todo, todo: done, now: now)
            == "Things \u{00B7} Complete a to-do \u{00B7} Already completed in Things \u{00B7} Waiting less than a minute")
        let plain = Self.item("c", minutesAgo: 5000, kind: "email.archive", subtitle: "From a list")
        #expect(WaitingQueue.name(plain, todo: nil) == "Email \u{00B7} Archive")
        #expect(WaitingQueue.detail(plain, todo: nil, now: now) == "From a list")
        // What the title of an email or a file says is not said again under it.
        let mail = Self.item("e", minutesAgo: 5, title: "Email to ada@example.com and 2 more")
        #expect(WaitingQueue.name(mail, todo: nil) == "Email to ada@example.com and 2 more")
        #expect(WaitingQueue.detail(mail, todo: nil, now: now) == "Waiting 5 min")
        #expect(WaitingQueue.detail(Self.item("f", minutesAgo: 5, title: ""), todo: nil, now: now) == "Waiting 5 min")
        let asked = Self.item("d", minutesAgo: 5, kind: "things.add_todo", title: "Order rope", from: "gate")
        #expect(WaitingQueue.detail(asked, todo: nil, now: now)
            == "Things \u{00B7} Add a to-do \u{00B7} Claude asked \u{00B7} Waiting 5 min")
    }

    @Test("a row the gate sends is read with who asked and when its event would be")
    func row() throws {
        let row = #"""
            {"id":"a","kind":"apple.event_create","origin":"task","createdAt":"2026-05-01T10:00:00.000Z","title":"Haul out",
            "rationale":"Claude asked.","rationaleFrom":"gate","confirm":"passkey","payloadHash":"h",
            "event":{"start":"2026-05-02T10:00:00.000Z","end":"2026-05-02T11:00:00.000Z","allDay":false}}
            """#
        let item = try JSONDecoder().decode(WaitingItem.self, from: Data(row.utf8))
        #expect(item.rationaleFrom == "gate")
        #expect(item.event == WaitingItem.Event(start: "2026-05-02T10:00:00.000Z", end: "2026-05-02T11:00:00.000Z", allDay: false))
    }

    @Test("the title counts what waits and is quiet when nothing does")
    func title() {
        #expect(WaitingQueue.title(count: 3) == "3 waiting for you")
        #expect(WaitingQueue.title(count: 0) == nil)
    }
}
