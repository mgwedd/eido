import CryptoKit
import Foundation
import Testing

@testable import Eido

@MainActor
struct ApprovalBatchTests {
    private let gate = ApprovalScriptGate()
    private let signer = SoftwareSigner(hasKey: true)
    private let changes = Counter()
    private let model: ApprovalBatchModel

    private init(pause: Duration = .zero) throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let changes = changes
        model = ApprovalBatchModel(
            approver: Approver(
                gate: GateClient(api: APIClient(origin: origin, transport: gate.transport)),
                signer: OwnerSigner(signer: signer, origin: origin)),
            changed: { changes.increment() }, refused: { false }, clock: { ApprovalFixture.clock }, pause: pause)
        for (id, title) in [("t-1", "First"), ("t-2", "Second"), ("t-3", "Third")] {
            gate.put(ApprovalScriptGate.Prepared(id: id, kind: "things.add_todo", payload: ApprovalScriptGate.todo(title)))
        }
    }

    private let items = [
        WaitingQueueTests.item("t-2", minutesAgo: 20, kind: "things.add_todo", title: "Second", batch: true),
        WaitingQueueTests.item("mail", minutesAgo: 60),
        WaitingQueueTests.item("t-1", minutesAgo: 30, kind: "things.add_todo", title: "First", batch: true),
        WaitingQueueTests.item("t-3", minutesAgo: 10, kind: "things.add_todo", title: "Third", batch: true),
    ]

    private static func results(_ ids: [String], _ execution: String = "executed") -> String {
        let rows = ids.map { #"{"intentId":"\#($0)","execution":"\#(execution)"}"# }.joined(separator: ",")
        return #"{"state":"approved","nudge":false,"items":[\#(rows)]}"#
    }

    @Test("one signature covers each hash, id and nonce, oldest first")
    func request() async throws {
        let t = try Self()
        t.model.choose(["t-2", "t-1"])
        await t.model.read(t.items)
        t.gate.answerDecision(200, Self.results(["t-1", "t-2"]))
        await t.model.approve()
        #expect(t.signer.signCount == 1)

        let sent = try #require(t.gate.transport.requests.last)
        #expect(sent.httpMethod == "POST")
        #expect(sent.url?.path == "/api/gate/approvals/batch/decision")
        #expect(sent.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let body = try #require(t.gate.bodies("decision").first)
        #expect(Set(body.keys) == ["items", "assertion"])
        #expect(body["items"] as? [[String: String]] == [
            ["intentId": "t-1", "nonce": "nonce-1"], ["intentId": "t-2", "nonce": "nonce-2"],
        ])

        let first = ApprovalFixture.hash(ApprovalScriptGate.todo("First"))
        let second = ApprovalFixture.hash(ApprovalScriptGate.todo("Second"))
        let signed = #"["eido.approval-batch.v1",[["\#(first)","t-1","nonce-1"],["\#(second)","t-2","nonce-2"]]]"#
        let assertion = try #require(body["assertion"] as? [String: String])
        let client = try #require(assertion["clientDataJSON"].flatMap(independentBase64URLDecode))
        let fields = try #require(try JSONSerialization.jsonObject(with: client) as? [String: String])
        #expect(fields["challenge"] == independentBase64URLEncode(Data(SHA256.hash(data: Data(signed.utf8)))))

        guard case .done(_, let results) = t.model.phase else {
            Issue.record("the phase is \(t.model.phase)")
            return
        }
        #expect(results.map { $0.text(kind: "things.add_todo") } == ["Done.", "Done."])
        #expect(t.changes.value == 1)
    }

    @Test("where a tap is enough for each, one tap sends the hash of what was read, with no Face ID")
    func tapped() async throws {
        let t = try Self()
        for (id, title) in [("t-1", "First"), ("t-2", "Second")] {
            t.gate.put(ApprovalScriptGate.Prepared(
                id: id, kind: "things.add_todo", payload: ApprovalScriptGate.todo(title), confirm: "tap"))
        }
        t.model.choose(["t-2", "t-1"])
        await t.model.read(t.items)
        #expect(!t.model.needsFace)
        t.gate.answerDecision(200, Self.results(["t-1", "t-2"]))
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        let sent = try #require(t.gate.transport.requests.last)
        #expect(sent.httpMethod == "POST")
        #expect(sent.url?.path == "/api/gate/intents/tap")
        let body = try #require(t.gate.bodies("tap").first)
        #expect(Set(body.keys) == ["items"])
        #expect(body["items"] as? [[String: String]] == [
            ["intentId": "t-1", "payloadHash": ApprovalFixture.hash(ApprovalScriptGate.todo("First"))],
            ["intentId": "t-2", "payloadHash": ApprovalFixture.hash(ApprovalScriptGate.todo("Second"))],
        ])
        guard case .done(_, let results) = t.model.phase else {
            Issue.record("the phase is \(t.model.phase)")
            return
        }
        #expect(results.map(\.intentId) == ["t-1", "t-2"])
    }

    @Test("one that takes a passkey, or does not say, has all of them signed", arguments: ["passkey", nil] as [String?])
    func mixed(confirm: String?) async throws {
        let t = try Self()
        t.gate.put(ApprovalScriptGate.Prepared(
            id: "t-1", kind: "things.add_todo", payload: ApprovalScriptGate.todo("First"), confirm: "tap"))
        t.gate.put(ApprovalScriptGate.Prepared(
            id: "t-2", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second"), confirm: confirm))
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        #expect(t.model.needsFace)
        t.gate.answerDecision(200, Self.results(["t-1", "t-2"]))
        await t.model.approve()
        #expect(t.signer.signCount == 1)
        #expect(t.gate.count("decision") == 1)
        #expect(t.gate.count("tap") == 0)
    }

    @Test("a tap that was refused, or got no answer, is not sent again and is never signed instead")
    func tapRefused() async throws {
        for answer in [409, nil] as [Int?] {
            let t = try Self()
            for (id, title) in [("t-1", "First"), ("t-2", "Second")] {
                t.gate.put(ApprovalScriptGate.Prepared(
                    id: id, kind: "things.add_todo", payload: ApprovalScriptGate.todo(title), confirm: "tap"))
            }
            t.model.choose(["t-1", "t-2"])
            await t.model.read(t.items)
            if let answer {
                t.gate.answerDecision(answer, #"{"code":"batch_refused","reason":"duplicate","intentId":"t-1","message":"No."}"#)
            } else {
                t.gate.loseDecision()
            }
            await t.model.approve()
            #expect(t.model.phase == .stopped(answer == nil
                ? BatchRules.unconfirmed
                : "One of them was in the list twice. It was \u{201C}First\u{201D}. Nothing was approved."))
            #expect(t.gate.count("tap") == 1)
            #expect(t.signer.signCount == 0)
        }
    }

    @Test("two is the least, and only what the gate allows can be chosen")
    func choosing() async throws {
        let t = try Self()
        for item in t.items where item.id == "mail" || item.id == "t-1" { t.model.toggle(item, in: t.items) }
        #expect(t.model.selection(in: t.items).map(\.id) == ["t-1"])
        #expect(!t.model.canRead(t.items))
        await t.model.read(t.items)
        #expect(t.gate.transport.requests.isEmpty)
    }

    @Test("ten is the most")
    func most() throws {
        let t = try Self()
        let many = (1...12).map { WaitingQueueTests.item("m-\($0)", minutesAgo: Double(100 - $0), kind: "things.add_todo", batch: true) }
        t.model.choose(BatchRules.all(many, todos: [:]))
        #expect(t.model.selection(in: many).map(\.id) == (1...10).map { "m-\($0)" })
        #expect(!t.model.canChoose(many[11], in: many))
        #expect(t.model.canChoose(many[0], in: many))
    }

    @Test("choosing all leaves out a to-do that Things already settled")
    func settled() {
        let items = [
            WaitingQueueTests.item("a", minutesAgo: 3, kind: "things.complete_todo", batch: true, todo: "td-1"),
            WaitingQueueTests.item("b", minutesAgo: 2, kind: "things.complete_todo", batch: true, todo: "td-2"),
        ]
        let todos = ["td-1": ApprovalTodo(id: "td-1", title: "x", status: "canceled")]
        #expect(BatchRules.all(items, todos: todos) == ["b"])
    }

    @Test("one that can't be shown, or was flagged, stops the batch before anything is signed", arguments: [
        ApprovalScriptGate.Prepared(id: "t-2", kind: "things.schedule_todo", payload: #"{"args":{"when":"today"},"kind":"things.schedule_todo"}"#),
        ApprovalScriptGate.Prepared(id: "t-2", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second"), injected: true),
        // Its original is read only on a screen of its own.
        ApprovalScriptGate.Prepared(id: "t-2", kind: "email.forward", payload: ApprovalScriptGate.forward),
    ])
    func stopsBeforeSigning(bad: ApprovalScriptGate.Prepared) async throws {
        let t = try Self()
        t.gate.put(bad)
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        #expect(t.model.phase == .choosing)
        #expect(t.model.notice?.hasPrefix("Second") == true)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
    }

    @Test("one that stopped the others is named, and they stay to be approved without it", arguments: [
        ("stale", .reopened, "t-2"), ("changed", .changed, "t-2"), ("not_pending", .gone, nil),
        ("not_found", .gone, nil), ("ineligible", .alone, nil),
    ] as [(String, BatchStop.Why, String?)])
    func refusal(reason: String, why: BatchStop.Why, look: String?) async throws {
        let t = try Self()
        try await t.stops(["t-1", "t-2"], reason: reason)
        #expect(t.model.stop == BatchStop(id: "t-2", why: why, look: look))
        #expect(t.model.going.map(\.id) == ["t-1"])
        #expect(t.changes.value == 1)
        // It says no more than the gate did, so the others wait for another press.
        #expect(t.gate.count("decision") == 1)
    }

    /// Reads `ids` and has the gate refuse the approval over `t-2`.
    private func stops(_ ids: [String], reason: String = "changed") async throws {
        model.choose(ids)
        await model.read(items)
        gate.answerDecision(409, #"{"code":"batch_refused","reason":"\#(reason)","intentId":"t-2","message":"No."}"#)
        await model.approve()
    }

    @Test("what became of the one that stopped the others comes from the list as it is now")
    func finds() {
        func waiting(_ id: String, from edited: String? = nil, batch: Bool = true) -> WaitingItem {
            WaitingItem(
                id: id, kind: "things.add_todo", origin: "task", createdAt: "2026-10-20T09:00:00Z", editedFrom: edited,
                title: nil, subtitle: nil, rationale: nil, rationaleFrom: nil, injection: nil, batchEligible: batch,
                thingsTodoId: nil, event: nil)
        }
        func find(_ named: String?, _ why: BatchStop.Why, _ items: [WaitingItem]?) -> BatchStop? {
            BatchStop.find(among: ["a", "b"], named: named, why: why, in: items)
        }
        let a = waiting("a")
        // An edit makes a new one in its place.
        #expect(find("b", .gone, [a, waiting("c", from: "b")]) == BatchStop(id: "b", why: .changed, look: "c"))
        #expect(find("b", .reopened, [a, waiting("b")]) == BatchStop(id: "b", why: .reopened, look: "b"))
        #expect(find("b", .changed, [a, waiting("c", from: "b", batch: false)]) == BatchStop(id: "b", why: .alone))
        #expect(find("b", .changed, [a]) == BatchStop(id: "b", why: .gone))
        // The gate did not name it: it is the one that left the list, or nobody knows.
        #expect(find(nil, .changed, [a]) == BatchStop(id: "b", why: .gone))
        #expect(find(nil, .changed, [a, waiting("b")]) == nil)
        #expect(find(nil, .changed, nil) == nil)
    }

    @Test("the others are prepared again, signed for together and approved, and the one left out is named")
    func approvesRest() async throws {
        let t = try Self()
        t.gate.waits([("t-1", nil), ("t-2", nil), ("t-3", nil)])
        try await t.stops(["t-1", "t-2", "t-3"])
        t.gate.answerDecision(200, Self.results(["t-1", "t-3"]))
        await t.model.approve()
        let body = try #require(t.gate.bodies("decision").last)
        #expect(body["items"] as? [[String: String]] == [
            ["intentId": "t-1", "nonce": "nonce-4"], ["intentId": "t-3", "nonce": "nonce-5"],
        ])
        guard case .done(let reads, _) = t.model.phase else {
            Issue.record("the phase is \(t.model.phase)")
            return
        }
        #expect(reads.map(\.id) == ["t-1", "t-3"])
        #expect(t.model.left.map(\.id) == ["t-2"])
    }

    @Test("one of the others that is no longer what was read stops them again, and nothing is signed")
    func restChanged() async throws {
        let t = try Self()
        try await t.stops(["t-1", "t-2", "t-3"])
        t.gate.put(ApprovalScriptGate.Prepared(
            id: "t-3", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Something else")))
        await t.model.approve()
        #expect(t.model.stop == BatchStop(id: "t-3", why: .changed, look: "t-3"))
        #expect(t.signer.signCount == 1)
        #expect(t.gate.count("decision") == 1)
    }

    @Test("the only one left is approved as one on its own")
    func approvesLastOne() async throws {
        let t = try Self()
        try await t.stops(["t-1", "t-2"], reason: "not_pending")
        t.gate.answerDecision(200, #"{"intentId":"t-1","state":"approved","execution":"executed"}"#)
        await t.model.approve()
        #expect(t.gate.transport.requests.last?.url?.path == "/api/gate/approvals/t-1/decision")
        guard case .done(_, let results) = t.model.phase else {
            Issue.record("the phase is \(t.model.phase)")
            return
        }
        #expect(results == [BatchResult(intentId: "t-1", execution: "executed")])
        // It is decided, so it does not wait any more.
        #expect(t.model.left.isEmpty)
    }

    @Test("looking at the one that changed shows it as it is now, in its place, and all can go again")
    func looks() async throws {
        let t = try Self()
        t.gate.waits([("t-1", nil), ("t-9", "t-2"), ("t-3", nil)])
        t.gate.put(ApprovalScriptGate.Prepared(
            id: "t-9", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second, edited")))
        try await t.stops(["t-1", "t-2", "t-3"], reason: "not_pending")
        #expect(t.model.stop == BatchStop(id: "t-2", why: .changed, look: "t-9"))
        await t.model.look()
        #expect(t.model.stop == nil)
        #expect(t.model.renewed == "t-9")
        #expect(t.model.going.map(\.id) == ["t-1", "t-9", "t-3"])
        #expect(t.model.going[1].content.title.contains("Second, edited"))
        #expect(t.gate.count("decision") == 1)
    }

    @Test("what stopped the others is said in a line")
    func stopWords() {
        #expect(BatchRules.stopped("Order rope", .changed) == "Order rope changed, so nothing was approved yet.")
        #expect(BatchRules.stopped("Order rope", .alone)
            == "Order rope has to be approved on its own, so nothing was approved yet.")
    }

    @Test("an answer that proves nothing is never read as approved or refused", arguments: [
        (500, #"{"code":"unavailable","message":"No."}"#), (200, "not json"),
        (200, #"{"state":"approved","nudge":false,"items":[{"intentId":"t-2"},{"intentId":"t-1"}]}"#),
    ])
    func unconfirmed(status: Int, body: String) async throws {
        let t = try Self()
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        t.gate.answerDecision(status, body)
        await t.model.approve()
        #expect(t.model.phase == .stopped(BatchRules.unconfirmed))
        #expect(t.gate.count("decision") == 1)
    }

    @Test("a cancelled Face ID keeps the reading and sends nothing")
    func cancelled() async throws {
        let t = try Self()
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        t.signer.failNextSign(with: .cancelled)
        await t.model.approve()
        guard case .reading(let reads) = t.model.phase else {
            Issue.record("the phase is \(t.model.phase)")
            return
        }
        #expect(reads.map(\.id) == ["t-1", "t-2"])
        #expect(t.gate.count("decision") == 0)
        #expect(t.model.notice == "Nothing was approved.")
    }

    @Test("after a cancelled Face ID, one that the gate now says something else of is read again first", arguments: [
        ApprovalScriptGate.Prepared(
            id: "t-2", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second"),
            about: #"{"version":1,"notes":[{"text":"It is in another list now.","warns":false}]}"#),
        ApprovalScriptGate.Prepared(
            id: "t-2", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second"), warnings: ["This one repeats another."]),
        ApprovalScriptGate.Prepared(
            id: "t-2", kind: "things.add_todo", payload: ApprovalScriptGate.todo("Second"), injected: true),
    ])
    func toldAnewAfterCancelling(now: ApprovalScriptGate.Prepared) async throws {
        let t = try Self()
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        t.signer.failNextSign(with: .cancelled)
        await t.model.approve()
        t.gate.put(now)
        await t.model.approve()
        #expect(t.model.stop == BatchStop(id: "t-2", why: .changed, look: "t-2"))
        #expect(t.signer.signCount == 0)
        #expect(t.gate.count("decision") == 0)
    }

    @Test("a second quick tap on Read approves nothing, and approving opens by itself")
    func pause() async throws {
        let t = try Self(pause: .milliseconds(200))
        t.model.choose(["t-1", "t-2"])
        await t.model.read(t.items)
        #expect(!t.model.canApprove)
        await t.model.approve()
        #expect(t.signer.signCount == 0)
        #expect(await waitUntil { t.model.canApprove })
    }

    @Test("Face ID says when something in a batch reaches other people")
    func faceReason() throws {
        let todo = try #require(try ApprovalFixture.content("things.add_todo", args: #"{"title":"Order rope"}"#))
        let event = try #require(try ApprovalFixture.content("calendar.delete", args: #"{"eventUid":"u"}"#))
        #expect(BatchRules.faceReason([todo, todo]) == "Approve these 2")
        #expect(BatchRules.faceReason([todo, event]) == "Approve these 2. 1 reaches other people")
        #expect(BatchRules.faceReason([event, event, todo]) == "Approve these 3. 2 reach other people")
    }

    @Test("the results tell what ran, what still runs and what did not")
    func summary() {
        let results = [
            BatchResult(intentId: "a", execution: "executed"), BatchResult(intentId: "b", execution: "running"),
            BatchResult(intentId: "c", execution: "failed"), BatchResult(intentId: "d", execution: "something new"),
        ]
        #expect(BatchRules.summary(results) == "Approved 4. 2 did not go through. 1 still running.")
        #expect(results[1].text(kind: "things.add_todo") == "Approved and still running. If it does not finish, What eido did says so.")
        #expect(results[3].text(kind: "things.add_todo") == "eido can't tell whether this went through. Check where it was going. eido won't do it again.")
    }

    @Test("why one is alone", arguments: [
        ("email.send", false, "One at a time: goes to another person"), ("file.move", false, "One at a time: changes your files"),
        ("things.add_todo", true, "One at a time: contains flagged text"), ("kite.fly", false, "One at a time"),
    ])
    func alone(kind: String, flagged: Bool, text: String) {
        #expect(BatchRules.alone(WaitingQueueTests.item("x", kind: kind, flagged: flagged)) == text)
    }
}
