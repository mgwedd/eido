import Foundation
import Testing

@testable import Eido

/// The demo's gate, asked by the app's own clients.
@MainActor
struct ApprovalDemoTests {
    private let gate: GateClient
    private let core: CoreClient
    private let approver: Approver

    private init() {
        let api = APIClient(origin: DemoServer.origin, transport: DemoServer())
        gate = GateClient(api: api)
        core = CoreClient(api: api)
        approver = Approver(gate: gate, signer: OwnerSigner(signer: SoftwareSigner(hasKey: true), origin: DemoServer.origin))
    }

    @Test("everything that waits can be read, checked and shown in full")
    func shown() async throws {
        let t = Self()
        let items = try await t.gate.waitingApprovals()
        #expect(items.map(\.id).sorted() == [
            "demo-alike", "demo-cancel", "demo-confirm", "demo-email", "demo-event", "demo-guest", "demo-long",
            "demo-reminder", "demo-todo", "demo-todo-2", "demo-trash",
        ])
        #expect(items.first { $0.id == "demo-email" }?.title == "Email to ada@example.com")
        for item in items {
            let approval = try await t.approver.prepare(item.id)
            #expect(approval.kind == item.kind)
            if item.kind != "confirm.field" { #expect(ApprovalContent(approval) != nil, "\(item.id)") }
        }
    }

    @Test("an approved proposal leaves the list and can't be decided twice")
    func approves() async throws {
        let t = Self()
        let approval = try await t.approver.prepare("demo-email")
        let result = try await t.approver.approve(approval, reason: "Send this email")
        #expect(result.execution == .executed)
        let left = try await t.gate.waitingApprovals()
        #expect(!left.contains { $0.id == "demo-email" })
        await #expect(throws: APIError.self) { try await t.approver.prepare("demo-email") }
    }

    @Test("a to-do is approved with one tap that names what was shown")
    func tapsOne() async throws {
        let t = Self()
        let approval = try await t.approver.prepare("demo-todo")
        #expect(!approval.needsFace)
        #expect(try await t.approver.approve(approval, reason: "Add this to-do").execution == .executed)
        let left = try await t.gate.waitingApprovals()
        #expect(!left.contains { $0.id == "demo-todo" })
    }

    @Test("a question sent again under its name gets the same answer and proposes nothing more")
    func askedAgain() async throws {
        let t = Self()
        let first = try await t.core.ask("Add order dock lines", askId: "q-1", onText: { _ in })
        let again = try await t.core.ask("Add order dock lines", askId: "q-1", onText: { _ in })
        #expect(again == first)
        let left = try await t.gate.waitingApprovals()
        #expect(left.count == 12)
    }

    @Test("only the latest preparation can be approved, as with the real gate")
    func oldNonce() async throws {
        let t = Self()
        let first = try await t.approver.prepare("demo-email")
        let second = try await t.approver.prepare("demo-email")
        #expect(first.prepared.nonce != second.prepared.nonce)
        await #expect(throws: ApprovalProblem.refused) { try await t.approver.approve(first, reason: "Send") }
        let left = try await t.gate.waitingApprovals()
        #expect(left.contains { $0.id == "demo-email" })
    }

    @Test("the value the card shows is confirmed, and another one is not")
    func confirmsShown() async throws {
        let t = Self()
        let approval = try await t.approver.prepare("demo-confirm")
        let field = try #require(ConfirmField(approval))
        try await t.core.confirm(field, value: nil)
        try await t.core.confirm(field, value: "$500.00")

        let other = #"{"args":{"confidence":0.7,"extractionId":"demo-extraction","field":"amount","source":{"docSha256":"d"},"threshold":0.8,"value":{"raw":"$4.12"}},"kind":"confirm.field"}"#
        let changed = try #require(ConfirmField(try ApprovalFixture.checked("confirm.field", other)))
        await #expect(throws: APIError.http(status: 409, code: "value_changed")) {
            try await t.core.confirm(changed, value: nil)
        }
    }

    @Test("the card of a value is closed by the hash of what was shown, and by nothing less")
    func closesConfirm() async throws {
        let t = Self()
        let approval = try await t.approver.prepare("demo-confirm")
        #expect(!approval.needsFace)
        await #expect(throws: BatchProblem.refused(reason: "changed", intentId: "demo-confirm")) {
            try await t.gate.tap(BatchTapBody(items: [
                .init(intentId: "demo-confirm", payloadHash: String(repeating: "a", count: 64)),
            ]))
        }
        struct Unnamed: Encodable { let intentId = "demo-confirm", decision = "approved" }
        await #expect(throws: APIError.http(status: 400, code: "invalid_request")) {
            let _: DecisionResult = try await t.gate.api.post(
                GateClient.approvalPath("demo-confirm", "decision"), body: Unnamed())
        }
        #expect(try await t.approver.approve(approval, reason: "Confirm the amount").execution == nil)
        let left = try await t.gate.waitingApprovals()
        #expect(!left.contains { $0.id == "demo-confirm" })
    }

    @Test("an edit replaces the proposal with a new one that waits")
    func edits() async throws {
        let t = Self()
        let edited = try await t.approver.edit("demo-todo", to: [
            "kind": "things.add_todo", "args": ["title": "Print 30 handouts"],
        ])
        #expect(edited.prepared.payload == #"{"args":{"title":"Print 30 handouts"},"kind":"things.add_todo"}"#)
        #expect(edited.prepared.editedFrom == "demo-todo")
        let items = try await t.gate.waitingApprovals()
        #expect(!items.contains { $0.id == "demo-todo" })
        #expect(items.first { $0.id == edited.intentId }?.title == "Print 30 handouts")
    }

    @Test("two to-dos are approved together, and an email is not one of them")
    func batch() async throws {
        let t = Self()
        let model = ApprovalBatchModel(approver: t.approver, changed: {}, refused: { false }, pause: .zero)
        let items = try await t.gate.waitingApprovals()
        #expect(BatchRules.eligible(items).map(\.id) == ["demo-todo", "demo-todo-2", "demo-reminder"])
        model.choose(["demo-todo", "demo-todo-2"])
        await model.read(items)
        // eido can undo both and nobody else is told, so a tap is enough.
        #expect(!model.needsFace)
        await model.approve()
        guard case .done(_, let results) = model.phase else {
            Issue.record("the phase is \(model.phase)")
            return
        }
        #expect(results.map(\.execution) == ["executed", "executed"])
        let left = try await t.gate.waitingApprovals()
        #expect(left.count == 9)
    }

    @Test("a tap for what has to be signed approves none of them")
    func tapRefused() async throws {
        let t = Self()
        let todo = try await t.approver.prepare("demo-todo")
        let email = try await t.approver.prepare("demo-email")
        let body = BatchTapBody(items: [todo, email].map {
            BatchTapBody.Item(intentId: $0.intentId, payloadHash: $0.payloadHash)
        })
        await #expect(throws: BatchProblem.refused(reason: "ineligible", intentId: "demo-email")) {
            try await t.gate.tap(body)
        }
        let left = try await t.gate.waitingApprovals()
        #expect(left.count == 11)
    }

    private func facts(_ id: String) async throws -> ApprovalFacts {
        ApprovalFacts(try await approver.prepare(id).prepared)
    }

    @Test("each thing the gate can say beside a proposal is in the demo")
    func beside() async throws {
        let t = Self()
        #expect(try await t.facts("demo-event").name == "Guests see: [personal] Slip 22 walk-through")

        let guest = try await t.facts("demo-guest")
        #expect(guest.parts.first?.fields.first { $0.label == "New guests" }?.value == "rosa@example.net")
        let sent = try #require(guest.parts.last)
        #expect(sent.title == "What each guest is sent")
        #expect(sent.fields.first { $0.label == "Where" }?.value == "Kai's place, 5 Elm Street")
        #expect(sent.fields.first { $0.label == "Notes" }?.value.contains("4412") == true)

        #expect(try await t.facts("demo-cancel").guests == ["ada@example.com", "kai@example.org"])
        #expect(try await t.facts("demo-reminder").name == "Ask about the bilge pump")
        #expect(try await t.facts("demo-alike").warnings.count == 2)
        #expect(try await t.facts("demo-email").warnings.count == 1)

        // The mailbox does not answer the first time.
        #expect(try await t.facts("demo-trash").held != nil)
        let found = try await t.facts("demo-trash")
        #expect(found.held == nil)
        #expect(found.name == "Winter storage, last places")
    }

    @Test("an email whose address was corrected loses its warning")
    func corrected() async throws {
        let t = Self()
        let edited = try await t.approver.edit("demo-alike", to: [
            "kind": "email.send", "connector": "gmail",
            "args": ["to": ["office@harbormarina.example.com"], "subject": "Slip 22", "body": "Hello"],
        ])
        #expect(ApprovalFacts(edited.prepared).warnings.isEmpty)
    }

    @Test("a question that is stopped gets no answer")
    func stopped() async throws {
        let t = Self()
        let asking = Task { try await t.core.ask("When is the workshop?", askId: "q-2", onText: { _ in }) }
        try await Task.sleep(for: .milliseconds(100))
        await t.core.stopAsk("q-2")
        await #expect(throws: (any Error).self) { try await asking.value }
    }

    @Test("a to-do asked for in the chat is proposed, and waits")
    func askedFor() async throws {
        let t = Self()
        let answer = try await t.core.ask("Add order dock lines", onText: { _ in })
        let intent = try #require(answer.proposalResult?.intents.first)
        #expect(intent.state == "pending")
        let approval = try await t.approver.prepare(intent.intentId)
        #expect(approval.args["title"]?.string == "Order dock lines")
        let left = try await t.gate.waitingApprovals()
        #expect(left.contains { $0.id == intent.intentId })
    }

    @Test("the demo names the to-do and the documents its proposals mention")
    func names() async throws {
        let t = Self()
        let todos = try await ApprovalReads.todos(["demo-things-winter"], core: t.core)
        #expect(todos["demo-things-winter"]?.title == "Order the winter cover")
        let sources = try await ApprovalReads.sources(["demo-doc-lease", "unknown"], core: t.core)
        #expect(sources.map(\.name) == ["Slip 22 lease.pdf"])
    }

    @Test("the demo knows the email behind a message id")
    func mail() async throws {
        let t = Self()
        let content = try #require(try ApprovalFixture.content("email.archive", args: #"{"messageIds":["demo-mail-marina"]}"#))
        let names = await ApprovalReads.names(for: [content], documentIds: ["demo-mail-marina"], core: t.core)
        let mail = try #require(names.mail["demo-mail-marina"])
        #expect(mail.subject == "Slip 22, before you renew")
        #expect(mail.sender?.contains("office@harbormarina.example.com") == true)
    }

    @Test("the payload text is written the way the gate hashes it")
    func canonical() {
        let value: JSONValue = ["b": [true, .null, 1.5, 7], "a": "x/y \"z\"\n"]
        #expect(DemoApprovals.canonical(value) == #"{"a":"x/y \"z\"\n","b":[true,null,1.5,7]}"#)
    }
}
