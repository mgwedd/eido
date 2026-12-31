import Foundation
import Testing

@testable import Eido

@MainActor
struct LapseTests {
    private let origin: ServerOrigin

    private init() throws {
        origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
    }

    private static let row =
        #"{"id":"old","kind":"email.send","title":"Email to ada@example.invalid","createdAt":"2027-01-01T10:00:00Z","lapsedAt":"2027-01-05T15:00:00Z","reason":"lapsed_waited","again":true}"#

    private func list(_ transport: FakeTransport) -> WaitingList {
        WaitingList(gate: GateClient(api: APIClient(origin: origin, transport: transport)), sessionRefused: {})
    }

    /// Spaces that the date format may make unbreakable are read as plain ones.
    private static func plain(_ text: String?) -> String? {
        text?.replacingOccurrences(of: "\u{202F}", with: " ").replacingOccurrences(of: "\u{00A0}", with: " ")
    }

    @Test("says when a proposal lapses, by how near that is", arguments: [
        ("2027-01-06T20:10:00Z", "Lapses today, 3:10 PM"),
        ("2027-01-07T20:10:00Z", "Lapses tomorrow, 3:10 PM"),
        ("2027-01-09T20:10:00Z", "Lapses Saturday, 3:10 PM"),
        ("2027-01-30T20:10:00Z", "Lapses Jan 30, 3:10 PM"),
    ])
    func lapsesLine(at: String, said: String) {
        #expect(Self.plain(ApprovalLapse.line(at, clock: ApprovalFixture.clock)) == said)
    }

    @Test("says nothing of a time the gate did not give")
    func noTime() {
        #expect(ApprovalLapse.line(nil, clock: ApprovalFixture.clock) == nil)
        #expect(ApprovalLapse.line("soon", clock: ApprovalFixture.clock) == nil)
    }

    @Test("lists those that lapsed, with why")
    func lapsed() async throws {
        let body = #"{"intents":[],"lapsed":[\#(Self.row)]}"#
        let waiting = list(FakeTransport { _ in (200, Data(body.utf8)) })
        await waiting.refresh()
        let item = try #require(waiting.lapsed.first)
        #expect(ApprovalLapse.name(item) == "Email to ada@example.invalid")
        #expect(ApprovalLapse.detail(item, clock: ApprovalFixture.clock).hasPrefix("It waited too long, so eido let it go \u{00B7} "))
    }

    @Test("proposing again answers with the new proposal and reads the list again")
    func again() async throws {
        let transport = FakeTransport { request in
            request.url?.lastPathComponent == "again"
                ? (200, Data(#"{"intentId":"new"}"#.utf8)) : (200, Data(#"{"intents":[]}"#.utf8))
        }
        let waiting = list(transport)
        #expect(await waiting.proposeAgain("old") == "new")
        #expect(transport.requests.map { $0.url?.path } == ["/api/gate/approvals/old/again", "/api/gate/approvals"])
        #expect(waiting.againProblem == nil)
    }

    @Test("says why one could not be proposed again", arguments: [
        ("already_decided", "It was already proposed again."),
        ("lapsed", "It can't be proposed again: its event has begun."),
        ("unavailable", "Not proposed. eido couldn't read Messages. Try again."),
    ])
    func refusedAgain(code: String, said: String) async throws {
        let waiting = list(FakeTransport { request in
            request.url?.lastPathComponent == "again"
                ? (409, Data(#"{"code":"\#(code)","message":"No."}"#.utf8)) : (200, Data(#"{"intents":[]}"#.utf8))
        })
        #expect(await waiting.proposeAgain("old") == nil)
        #expect(waiting.againProblem == said)
        #expect(waiting.againFailed == "old")
    }

    @Test("an email that asks for more of its replies than the rules leave says what is heard")
    func repliesLess() throws {
        let payload =
            #"{"args":{"body":"Hi","subject":"S","to":["a@example.invalid"]},"kind":"email.send","replies":{"days":14,"hide":[],"see":85}}"#
        var prepared = try ApprovalFixture.checked("email.send", payload).prepared
        func remark(_ most: RepliesMost?) throws -> String? {
            prepared.repliesMost = most
            let content = try #require(ApprovalContent(try CheckedApproval(prepared), clock: ApprovalFixture.clock))
            return content.fields.first { $0.id == "beside.replies" }?.remark
        }
        #expect(
            try remark(RepliesMost(see: 45, hide: ["people"]))
                == "Your rules allow less. eido gets a short summary of the replies, for 14 days after it is sent, with names hidden.")
        #expect(try remark(RepliesMost(see: 100, hide: [])) == nil)
        #expect(try remark(nil) == nil)
    }
}
