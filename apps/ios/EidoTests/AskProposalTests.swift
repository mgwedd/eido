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

    @Test("the web screen for a proposal follows the tier, and a forbidden one has none")
    func destinations() {
        #expect(AskPresentation.destination(for: .init(id: "i", tier: .approval)) == .queue)
        #expect(AskPresentation.destination(for: .init(id: "i", tier: .auto)) == .activity)
        #expect(AskPresentation.destination(for: .init(id: "i", tier: .forbidden)) == nil)
    }

    // MARK: Proposing

    @Test("proposing sends the intent to core as a reactive proposal and points at the queue")
    func proposesToTheQueue() async throws {
        let (ask, transport) = try await answered(intents: Self.stored(tier: "approval"))
        let id = try #require(ask.entries.first?.id)
        await ask.propose(id, followUp: 0)
        #expect(ask.entries.first?.proposals == [0: .proposed(.queue)])
        let request = try #require(transport.requests.last)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/core/intents")
        let sent = try #require(request.httpBody)
        let body = try #require(try JSONSerialization.jsonObject(with: sent) as? [String: Any])
        #expect(body["origin"] as? String == "reactive")
        #expect((body["intent"] as? [String: Any])?["kind"] as? String == "email.archive")
    }

    @Test("an intent the gate runs on its own policy points at Activity")
    func proposesToActivity() async throws {
        let (ask, _) = try await answered(intents: Self.stored(tier: "auto"))
        await ask.propose(try #require(ask.entries.first?.id), followUp: 0)
        #expect(ask.entries.first?.proposals == [0: .proposed(.activity)])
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
}
