import Foundation
import Testing

@testable import Eido

@MainActor
struct AskProposalTests {
    private nonisolated static let archive = #"{"kind":"email.archive","connector":"gmail","args":{"messageIds":["gm-1","gm-2"]}}"#

    private nonisolated static func answer(
        status: String = "answered", followUps: String? = #"[{"label":"Archive matching emails","intent":\#(archive)}]"#
    ) -> String {
        let followUpsJSON = followUps.map { #","followUps":\#($0)"# } ?? ""
        return #"""
        {"status":"\#(status)","answer":"Two invoices.","citations":[],"coverage":{"searched":9,"matched":2,"readInFull":2,"label":"read 2 of 2"},"figures":[],"possiblyTruncated":false\#(followUpsJSON)}
        """#
    }

    private func decode(_ json: String) throws -> AskAnswer {
        try JSONDecoder().decode(AskAnswer.self, from: Data(json.utf8))
    }

    /// An asked model whose core answers `/ask` with `ask` and `/intents` with `intents`.
    private func answered(
        ask: String = AskProposalTests.answer(),
        intents: @escaping @Sendable (URLRequest) -> (status: Int, body: Data),
        refused: @escaping @Sendable () async -> Bool = { false }
    ) async throws -> (AskModel, FakeTransport) {
        let transport = FakeTransport { request in
            switch request.url?.path ?? "" {
            case "/api/core/ask": (200, Data(ask.utf8))
            case "/api/core/intents": intents(request)
            default: (404, Data())
            }
        }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let model = AskModel(
            core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: refused)
        model.draft = "Archive the invoices"
        model.send()
        #expect(await waitUntil { !model.isPending })
        return (model, transport)
    }

    private nonisolated static func stored(tier: String) -> @Sendable (URLRequest) -> (status: Int, body: Data) {
        { _ in (200, Data(#"{"id":"intent-1","tier":"\#(tier)","state":"pending"}"#.utf8)) }
    }

    // MARK: Decoding

    @Test("follow-ups decode with their label and the intent kept whole")
    func decodesFollowUps() throws {
        let result = try decode(Self.answer())
        #expect(result.followUps?.map(\.label) == ["Archive matching emails"])
        #expect(result.followUps?.first?.intent == .object([
            "kind": .string("email.archive"),
            "connector": .string("gmail"),
            "args": .object(["messageIds": .array([.string("gm-1"), .string("gm-2")])]),
        ]))
    }

    @Test("a reply with no followUps key decodes and offers none")
    func absentFollowUps() throws {
        let result = try decode(Self.answer(followUps: nil))
        #expect(result.followUps == nil)
        #expect(AskPresentation.followUps(of: result).isEmpty)
    }

    @Test("only an answered reply offers its follow-ups")
    func onlyAnswered() throws {
        #expect(AskPresentation.followUps(of: try decode(Self.answer())).count == 1)
        #expect(AskPresentation.followUps(of: try decode(Self.answer(status: "refused"))).isEmpty)
        #expect(AskPresentation.followUps(of: try decode(Self.answer(status: "no_match"))).isEmpty)
    }

    @Test("an intent survives a decode and encode without losing a field")
    func intentRoundTrip() throws {
        let intent = try #require(try decode(Self.answer()).followUps?.first?.intent)
        let sent = try JSONEncoder().encode(IntentProposalRequest(intent: intent))
        let object = try #require(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
        #expect(object["origin"] as? String == "reactive")
        let sentIntent = try #require(object["intent"] as? [String: Any])
        #expect(sentIntent["kind"] as? String == "email.archive")
        #expect(sentIntent["connector"] as? String == "gmail")
        #expect((sentIntent["args"] as? [String: Any])?["messageIds"] as? [String] == ["gm-1", "gm-2"])
    }

    // MARK: Proposing

    @Test("proposing sends the intent to core as a reactive proposal, and it waits under the id the gate gave it")
    func proposesToTheQueue() async throws {
        let (ask, transport) = try await answered(intents: Self.stored(tier: "approval"))
        let id = try #require(ask.entries.first?.id)
        await ask.propose(id, followUp: 0)
        #expect(ask.entries.first?.proposals == [0: .waiting("intent-1")])
        let request = try #require(transport.requests.last)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/core/intents")
        let sent = try #require(request.httpBody)
        let body = try #require(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
        #expect(body["origin"] as? String == "reactive")
        #expect((body["intent"] as? [String: Any])?["kind"] as? String == "email.archive")
    }

    @Test("an intent the gate runs on its own policy reads as done, not as waiting")
    func proposesToActivity() async throws {
        let (ask, _) = try await answered(intents: Self.stored(tier: "auto"))
        await ask.propose(try #require(ask.entries.first?.id), followUp: 0)
        #expect(ask.entries.first?.proposals == [0: .ran("intent-1")])
    }

    @Test("a forbidden intent, a core error and an unreadable answer all read as not confirmed")
    func failures() async throws {
        let cases: [@Sendable (URLRequest) -> (status: Int, body: Data)] = [
            Self.stored(tier: "forbidden"),
            { _ in (500, Data()) },
            { _ in (200, Data(#"{"unexpected":true}"#.utf8)) },
        ]
        for intents in cases {
            let (ask, _) = try await answered(intents: intents)
            await ask.propose(try #require(ask.entries.first?.id), followUp: 0)
            #expect(ask.entries.first?.proposals == [0: .failed])
        }
    }

    @Test("a refusal by core checks the gate session and reads as not confirmed")
    func refusal() async throws {
        let checked = Counter()
        let (ask, _) = try await answered(intents: { _ in (403, Data()) }, refused: {
            checked.increment()
            return false
        })
        await ask.propose(try #require(ask.entries.first?.id), followUp: 0)
        #expect(ask.entries.first?.proposals == [0: .failed])
        #expect(checked.value == 1)
    }

    @Test("a follow-up is proposed once, and a follow-up that does not exist sends nothing")
    func proposesOnce() async throws {
        let (ask, transport) = try await answered(intents: Self.stored(tier: "approval"))
        let id = try #require(ask.entries.first?.id)
        await ask.propose(id, followUp: 0)
        await ask.propose(id, followUp: 0)
        await ask.propose(id, followUp: 1)
        await ask.propose(UUID(), followUp: 0)
        #expect(transport.requests.filter { $0.url?.path == "/api/core/intents" }.count == 1)
    }

    @Test("a reply that is not answered proposes nothing even when it carries follow-ups")
    func notAnswered() async throws {
        let (ask, transport) = try await answered(
            ask: Self.answer(status: "refused"), intents: Self.stored(tier: "approval"))
        await ask.propose(try #require(ask.entries.first?.id), followUp: 0)
        #expect(ask.entries.first?.proposals.isEmpty == true)
        #expect(transport.requests.allSatisfy { $0.url?.path != "/api/core/intents" })
    }

    // MARK: Requests

    private nonisolated static func request(_ result: String) -> String {
        #"""
        {"status":"answered","answer":"","citations":[],"coverage":{"searched":0,"matched":0,"readInFull":0,"label":"nothing searched"},"figures":[],"possiblyTruncated":false,"proposalResult":\#(result)}
        """#
    }

    private nonisolated static let proposed =
        #"{"status":"proposed","intents":[{"intentId":"i-1","kind":"things.add_todo","title":"Order rope","state":"pending"},{"intentId":"i-2","kind":"apple.reminder_create","state":"executed"}]}"#

    /// A model whose question came back with `result`, and whose core answers each further request in turn.
    private func requested(
        _ result: String, then answers: [(path: String, status: Int, body: String)] = [], proposals: Counter = Counter(),
        spoken: Bool = false
    ) async throws -> (AskModel, FakeTransport) {
        let transport = FakeTransport { request in
            let path = request.url?.path ?? ""
            if path == "/api/core/ask" { return (200, Data(Self.request(result).utf8)) }
            let sent = (request.httpBody.map { String(decoding: $0, as: UTF8.self) } ?? "").contains("picks") ? 1 : 0
            let matching = answers.filter { $0.path == path }
            guard !matching.isEmpty else { throw URLError(.timedOut) }
            let answer = matching[min(sent, matching.count - 1)]
            return (answer.status, Data(answer.body.utf8))
        }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let model = AskModel(core: CoreClient(api: APIClient(origin: origin, transport: transport)), onRefused: { false })
        model.onProposed = { proposals.increment() }
        let words = "Email Ada about the rope\nBlue, 20 m"
        if spoken {
            _ = await model.sendSpoken(words)
        } else {
            model.draft = words
            model.send()
            #expect(await waitUntil { !model.isPending })
        }
        return (model, transport)
    }

    private func bodies(_ transport: FakeTransport, _ path: String) throws -> [JSONValue] {
        try transport.requests.filter { $0.url?.path == path }.map {
            try JSONDecoder().decode(JSONValue.self, from: $0.httpBody ?? Data())
        }
    }

    @Test("a request says what was proposed, and everything that waits is read again")
    func requestProposed() async throws {
        let proposals = Counter()
        let (ask, _) = try await requested(Self.proposed, proposals: proposals)
        guard case .answered(let result)? = ask.entries.first?.request?.step else {
            Issue.record("expected what was proposed")
            return
        }
        #expect(ProposalWords.summary(result.intents) == "1 done, 1 sent for your approval")
        #expect(result.intents.map { ProposalWords.outcome($0) } == ["Waits for you", "Done"])
        #expect(ProposalQuestion(result) == nil)
        #expect(ProposalWords.nothing(result) == nil)
        #expect(proposals.value == 1)
    }

    @Test(
        "a request that was proposed only in part says so, and never asks what would send it all again",
        arguments: [
            (#""status":"rejected","reason":"part_failed""#, "eido couldn't turn the rest into an action. Ask for it on its own."),
            (
                #""status":"needs_choice","choice":{"target":"things_list","options":[{"value":"l-1","label":"Boat"}]}"#,
                "eido couldn't turn the rest into an action. Ask for it on its own."
            ),
            (#""status":"proposed","reason":"reminders_unread""#, "Can't reach Reminders on your Mac, so that part was not proposed."),
        ])
    func requestInPart(status: String, rest: String) async throws {
        let (ask, _) = try await requested(Self.proposed.replacingOccurrences(of: #""status":"proposed""#, with: status))
        guard case .answered(let result)? = ask.entries.first?.request?.step else {
            Issue.record("expected what was proposed")
            return
        }
        #expect(ProposalWords.rest(result) == rest)
        #expect(ProposalWords.nothing(result) == nil)
        #expect(ProposalQuestion(result) == nil)
    }

    @Test("each thing core asks first is sent back with everything picked so far")
    func requestQuestions() async throws {
        let (ask, transport) = try await requested(
            #"{"status":"needs_connector","intents":[],"connectors":[{"connector":"gmail","label":"Gmail"},{"connector":"proton-mail","label":"Proton Mail"}]}"#,
            then: [
                ("/api/core/proposals", 200, #"{"status":"needs_choice","intents":[],"choice":{"target":"things_list","options":[{"value":"l-1","label":"Boat"}]}}"#),
                ("/api/core/proposals", 200, Self.proposed),
            ])
        let id = try #require(ask.entries.first?.id)
        await ask.choose(id, "gmail")
        guard case .answered(let asked)? = ask.entries.first?.request?.step else {
            Issue.record("expected the second question")
            return
        }
        #expect(ProposalQuestion(asked)?.options.map(\.label) == ["Boat"])
        await ask.choose(id, "l-1")
        let text: JSONValue = "Email Ada about the rope\nBlue, 20 m"
        #expect(try bodies(transport, "/api/core/proposals") == [
            ["text": text, "connector": "gmail"],
            ["text": text, "connector": "gmail", "picks": ["thingsList": "l-1"]],
        ])
        // Once it is proposed there is nothing left to pick.
        await ask.choose(id, "l-1")
        #expect(try bodies(transport, "/api/core/proposals").count == 2)
    }

    @Test("the pick for a spoken request says that it was spoken, so what comes of it still waits")
    func spokenPick() async throws {
        let (ask, transport) = try await requested(
            #"{"status":"needs_choice","intents":[],"choice":{"target":"things_list","options":[{"value":"l-1","label":"Boat"}]}}"#,
            then: [("/api/core/proposals", 200, Self.proposed)], spoken: true)
        await ask.choose(try #require(ask.entries.first?.id), "l-1")
        #expect(try bodies(transport, "/api/core/proposals") == [
            ["text": "Email Ada about the rope\nBlue, 20 m", "picks": ["thingsList": "l-1"], "spoken": true],
        ])
    }

    @Test("a request that came to nothing can be kept as a to-do in the owner's words")
    func keepAsTodo() async throws {
        let (ask, transport) = try await requested(
            #"{"status":"empty","intents":[]}"#,
            then: [("/api/core/intents", 200, #"{"id":"i-9","tier":"approval","state":"pending"}"#)])
        let id = try #require(ask.entries.first?.id)
        await ask.keepAsTodo(id)
        #expect(try bodies(transport, "/api/core/intents") == [[
            "origin": "reactive",
            "intent": ["kind": "things.add_todo", "args": ["title": "Email Ada about the rope", "notes": "Blue, 20 m"]],
        ]])
        guard case .answered(let result)? = ask.entries.first?.request?.step else {
            Issue.record("expected the to-do")
            return
        }
        #expect(result.intents.map(\.intentId) == ["i-9"])
        #expect(result.intents.map { ProposalWords.outcome($0) } == ["Waits for you"])
        // It is not proposed twice.
        await ask.keepAsTodo(id)
        #expect(try bodies(transport, "/api/core/intents").count == 1)
    }

    @Test("a request with no answer may have been proposed, and is not sent again")
    func requestUnclear() async throws {
        let proposals = Counter()
        let (ask, transport) = try await requested(#"{"status":"rejected","intents":[]}"#, proposals: proposals)
        let id = try #require(ask.entries.first?.id)
        await ask.keepAsTodo(id)
        #expect(ask.entries.first?.request?.step == .unclear)
        #expect(try bodies(transport, "/api/core/intents").count == 1)
        #expect(proposals.value == 1)
    }

    @Test("a request that came to nothing says which app on the Mac could not be read", arguments: [
        ("calendar_unread", "Can't reach Calendar on your Mac. Nothing was proposed."),
        ("reminders_unread", "Can't reach Reminders on your Mac. Nothing was proposed."),
        ("calendar_and_reminders_unread", "Can't reach Calendar and Reminders on your Mac. Nothing was proposed."),
        ("another", "eido couldn't work on that request. Try again."),
    ])
    func refusedRequests(reason: String, words: String) throws {
        let result = try JSONDecoder().decode(
            ProposalResult.self, from: Data(#"{"status":"refused","intents":[],"reason":"\#(reason)"}"#.utf8))
        #expect(ProposalWords.nothing(result) == words)
    }

    @Test("only an answer that turns a request away says that nothing was proposed", arguments: [
        (503, "gate_unavailable", nil), (503, "busy", nil), (502, "unconfirmed", nil), (500, "internal", nil),
        (429, "rate_limited", "eido has taken all the requests it can this hour. Nothing was proposed. Try again later."),
        (400, "invalid", "This could not be sent. Nothing was proposed."),
    ] as [(Int, String, String?)])
    func requestFailures(status: Int, code: String, words: String?) async throws {
        let (ask, _) = try await requested(
            #"{"status":"needs_connector","intents":[],"connectors":[{"connector":"gmail","label":"Gmail"}]}"#,
            then: [("/api/core/proposals", status, #"{"error":{"code":"\#(code)","message":"No."}}"#)])
        await ask.choose(try #require(ask.entries.first?.id), "gmail")
        #expect(ask.entries.first?.request?.step == words.map { AskModel.Request.Step.failed($0) } ?? .unclear)
    }

    @Test("a title too long for Things is cut, and the notes keep every word")
    func longTodo() {
        let long = String(repeating: "a", count: 501)
        #expect(AskModel.todoAsWritten("\(long)\nmore") == [
            "title": .string(String(repeating: "a", count: 500)), "notes": .string("\(long)\nmore"),
        ])
        #expect(AskModel.todoAsWritten("  Order rope ") == ["title": "Order rope"])
    }
}

struct CardLinksTests {
    @Test("only the address of a card, as eido writes it, becomes a link")
    func pieces() {
        #expect(CardLinks.pieces("Do it at Connections (/?open=connections).") == [
            .text("Do it at Connections "), .card(ThingRef(.connections, [:])), .text("."),
        ])
        #expect(CardLinks.pieces("(/?open=waiting&intent=a%2Fb)") == [.card(ThingRef(.waiting, ["intent": "a/b"]))])
        #expect(CardLinks.pieces("Who gets what (/?open=access&thing=area:email&party=claude)") == [
            .text("Who gets what "), .card(ThingRef(.access, ["thing": "area:email", "party": "claude"])),
        ])
        // The iPhone has no card for the model.
        #expect(CardLinks.pieces("Settings (/?open=model)") == [.text("Settings "), .elsewhere])
        for text in [
            "https://example.com/?open=connections", "[Open](https://example.com)", "(https://example.com/?open=waiting)",
            "/?open=waiting", "(/open=waiting)", "(/?open=waiting", "(/?open=waiting&intent=a b)",
        ] {
            #expect(CardLinks.pieces(text) == [.text(text)])
        }
    }

    @Test("a link in an answer leads to its card and to nothing else")
    func addresses() throws {
        let ref = ThingRef(.waiting, ["intent": "a/b?c&d"])
        let url = try #require(CardLinks.url(ref))
        #expect(CardLinks.ref(url) == ref)
        #expect(CardLinks.ref(try #require(URL(string: "https://example.com/waiting"))) == nil)
        #expect(CardLinks.ref(try #require(URL(string: "eido-card://nothing"))) == nil)
        let styled = CardLinks.styled("Open Health (/?open=health) or https://example.com")
        #expect(styled.runs.compactMap { $0.link } == [URL(string: "eido-card://health")])
        #expect(String(styled.characters) == "Open Health (open it) or https://example.com")
    }

    @Test("an address is never read aloud")
    func spoken() {
        #expect(CardLinks.spoken("Do it at Connections (/?open=connections).") == "Do it at Connections.")
        #expect(CardLinks.spoken("Do it at Settings (/?open=model), then ask.") == "Do it at Settings, then ask.")
    }
}
