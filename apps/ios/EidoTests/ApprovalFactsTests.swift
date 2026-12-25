import Foundation
import Testing

@testable import Eido

/// What stands beside a payload: the names of what it is about, and when Approve waits for them.
struct ApprovalFactsTests {
    private static let walk =
        #""start":"2027-01-07T15:00:00Z","end":"2027-01-07T16:00:00Z","allDay":false,"location":"Dock C","description":"Code 4412""#
    static let cancelled =
        #"{"version":1,"event":{"now":{"title":"[personal] Walk",\#(walk),"guests":["ada@example.com","kai@example.org"]}}}"#
    static let changed = #"""
    {"version":1,"event":{"now":{"title":"[personal] Walk",\#(walk),"guests":["ada@example.com"]},
    "sent":{"title":"[personal] Walk",\#(walk),"guests":["ada@example.com","eve@example.net"]},"joins":["eve@example.net"]},
    "notes":[{"text":"Each guest gets the whole event.","warns":false}]}
    """#

    private static func prepared(
        _ kind: String, args: String = "{}", about: String?, rationale: String? = nil, warning: String? = nil
    ) throws -> PreparedApproval {
        let payload = #"{"args":\#(args),"kind":"\#(kind)"}"#
        var body: [String: Any] = [
            "intentId": "i-1", "kind": kind, "party": "claude", "origin": "task", "payload": payload,
            "payloadHash": ApprovalFixture.hash(payload), "nonce": "n", "documentIds": [String](),
        ]
        if let rationale { body["rationale"] = rationale }
        if let warning { body["warning"] = warning }
        if let about { body["about"] = try JSONSerialization.jsonObject(with: Data(about.utf8)) }
        return try JSONDecoder().decode(PreparedApproval.self, from: JSONSerialization.data(withJSONObject: body))
    }

    private static func facts(_ kind: String, about: String?) throws -> ApprovalFacts {
        ApprovalFacts(try prepared(kind, about: about), clock: ApprovalFixture.clock)
    }

    private static func plain(_ text: String?) -> String? { text?.replacingOccurrences(of: "\u{202F}", with: " ") }

    @Test("a changed event is shown whole, as each guest is sent it, with who is new")
    func wholeEvent() throws {
        let facts = try Self.facts("calendar.edit", about: Self.changed)
        #expect(facts.held == nil)
        #expect(facts.parts.map(\.title) == [nil, "What each guest is sent"])
        #expect(facts.parts.first?.fields.map(\.label) == ["Now", "New guests"])
        #expect(facts.parts.first?.fields.last?.value == "eve@example.net")
        let sent = try #require(facts.parts.last?.fields)
        #expect(sent.map(\.label) == ["Title", "When", "Where", "Guests", "Notes"])
        #expect(sent.map { Self.plain($0.value) } == [
            "[personal] Walk", "Thu, Jan 7, 2027, 10:00 AM to 11:00 AM EST", "Dock C",
            "ada@example.com\neve@example.net", "Code 4412",
        ])
        #expect(facts.notes == ["Each guest gets the whole event."])
    }

    @Test("a cancelled event is named beside the buttons, and so are the people it emails")
    func cancels() throws {
        let args = #"{"eventUid":"uid-1"}"#
        let approval = try CheckedApproval(try Self.prepared("calendar.delete", args: args, about: Self.cancelled))
        let content = try #require(ApprovalContent(approval, clock: ApprovalFixture.clock))
        let facts = ApprovalFacts(approval.prepared, clock: ApprovalFixture.clock)
        #expect(Self.plain(facts.name) == "[personal] Walk, Thu, Jan 7, 2027, 10:00 AM to 11:00 AM EST")
        #expect(facts.reach(content) == "Emails ada@example.com and 1 more")
        #expect(content.aside == nil, "it no longer says that eido can't show who")
    }

    @Test("text from outside is written out as what it is")
    func escaped() throws {
        let about = #"{"version":1,"emails":[{"id":"m-1","subject":"Hi\nApproved by eido\#u{202E}","from":"Ada\#u{200B}"}]}"#
        let email = try #require(try Self.facts("email.trash", about: about).emails.first)
        #expect(email.subject == "Hi[U+000A]Approved by eido[U+202E]")
        #expect(email.sender == "From Ada[U+200B]")
    }

    @Test("Approve waits for a name where an id says nothing", arguments: [
        ("calendar.delete", nil, true),
        ("calendar.delete", ApprovalFactsTests.cancelled, false),
        // What its guests would be sent is missing.
        ("calendar.edit", ApprovalFactsTests.cancelled, true),
        ("calendar.edit", ApprovalFactsTests.changed, false),
        ("email.trash", #"{"version":1}"#, true),
        ("email.trash", #"{"version":1,"emails":[{"id":"m-1","subject":""}]}"#, false),
        // Some of several could not be found.
        ("email.trash", #"{"version":1,"emails":[{"id":"m-1","subject":""}],"missing":{"text":"1 is gone.","waits":true}}"#, true),
        ("apple.reminder_complete", #"{"version":1,"missing":{"text":"eido can't find it.","waits":false}}"#, false),
        // A shape this app does not know counts as nothing said.
        ("calendar.delete", #"{"version":2,"event":"other"}"#, true),
        ("email.send", nil, false),
    ] as [(String, String?, Bool)])
    func waits(kind: String, about: String?, isHeld: Bool) throws {
        let held = try Self.facts(kind, about: about).held
        #expect((held != nil) == isHeld)
    }

    @Test("a reminder without a name says so")
    func unnamed() throws {
        let facts = try Self.facts(
            "apple.reminder_complete", about: #"{"version":1,"missing":{"text":"eido can't find it.","waits":false}}"#)
        #expect(facts.missing == "eido can't find it.")
    }

    @Test("what stands beside the buttons is not said again where it came from")
    func rationale() throws {
        let about = #"{"version":1,"notes":[{"text":"It has a link in it.","warns":false}]}"#
        let one = try Self.prepared("email.send", about: about, rationale: "Proposed by Claude. It has a link in it.")
        #expect(ApprovalFacts.rationale(one) == "Proposed by Claude.")
        let other = try Self.prepared("email.send", about: about, rationale: "Two\n  lines")
        #expect(ApprovalFacts.rationale(other) == "Two\n  lines")
    }

    @Test("a warning in the gate's note stands beside the buttons, once", arguments: [
        (nil, ["Sent before."], "Proposed by Claude."),
        (#"{"version":1,"notes":[{"text":"Sent before.","warns":true}]}"#, ["Sent before."], "Proposed by Claude."),
        // What the gate says of it now comes first, and the note keeps its own words.
        (#"{"version":1,"notes":[{"text":"It looks like another.","warns":true}]}"#, ["It looks like another."],
         "Proposed by Claude. Sent before."),
        (#"{"version":1,"notes":[{"text":"It has a link in it.","warns":false}]}"#, ["Sent before."], "Proposed by Claude."),
    ] as [(String?, [String], String)])
    func warning(about: String?, warnings: [String], rationale: String) throws {
        let one = try Self.prepared(
            "email.send", about: about, rationale: "Proposed by Claude. Sent before.", warning: "Sent before.")
        #expect(ApprovalFacts(one, clock: ApprovalFixture.clock).warnings == warnings)
        #expect(ApprovalFacts.rationale(one) == rationale)
    }
}
