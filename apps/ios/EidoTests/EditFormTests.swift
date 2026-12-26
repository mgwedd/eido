import Foundation
import Testing

@testable import Eido

private enum EditCases {
    static let send = #"""
    {"kind":"email.send","args":{"to":["a@example.invalid","b@example.invalid"],"cc":["c@example.invalid"],
    "subject":"Quote","body":"Hello","draftId":"draft-1"}}
    """#
    static let sendFrom = #"""
    {"kind":"email.send","connector":"gmail","from":"owner@Example.invalid","sensitivity":"sensitive",
    "args":{"to":["a@example.invalid"],"subject":"Quote","body":"Hello"}}
    """#
    static let event = #"""
    {"kind":"calendar.create","args":{"entity":"personal","title":"Lease review","start":"2026-11-01T14:00:00Z",
    "end":"2026-11-01T15:00:00Z","allDay":false,"location":"Office","description":"Bring the lease",
    "guests":["pm@example.invalid"]}}
    """#
    static let appleTimed = #"""
    {"kind":"apple.event_create","args":{"calendarId":"cal-home","title":"Dentist","start":"2026-11-01T14:00:00Z",
    "end":"2026-11-01T15:00:00Z","allDay":false,"notes":"Bring the card"}}
    """#
    static let appleAllDay = #"""
    {"kind":"apple.event_update","args":{"id":"ev-1","calendarId":"cal-home","title":"Trip",
    "start":"2026-11-01T00:00:00Z","end":"2026-11-03T00:00:00Z","allDay":true}}
    """#
    static let move = #"""
    {"kind":"file.move","args":{"root":"notes","path":"inbox/plan.md","toPath":"projects/2026/plan.md"}}
    """#

    static let domains = #"""
    {"kind":"email.send","connector":"gmail","from":"owner@example.invalid","recipientDomains":[
    {"domain":"example.com","kind":"business"},{"domain":"mail.example","kind":"provider"},
    {"domain":"example.org","kind":"personal"}],
    "args":{"to":["ada@Example.com"],"cc":["bea@mail.example","cy@example.org"],"subject":"Hi","body":"Hello"}}
    """#

    /// A payload, and its fields with what they hold.
    static let offered: [(String, [String])] = [
        (send, ["to=[a@example.invalid|b@example.invalid]", "cc=[c@example.invalid]", "bcc=[]", "subject=Quote", "body=Hello"]),
        (sendFrom, ["from=gmail:owner@example.invalid", "to=[a@example.invalid]", "cc=[]", "bcc=[]", "subject=Quote", "body=Hello"]),
        (#"{"kind":"email.reply","args":{"messageId":"m","to":["a@example.invalid"],"cc":["x@example.invalid"],"body":"Hi","replyAll":false}}"#,
         ["to=[a@example.invalid]", "body=Hi"]),
        (#"{"kind":"email.forward","args":{"messageId":"m","to":["a@example.invalid"]}}"#, ["to=[a@example.invalid]", "note="]),
        (#"{"kind":"calendar.edit","args":{"eventUid":"u","guests":[],"title":"New"}}"#, ["guests=[]"]),
        (#"{"kind":"apple.reminder_create","args":{"listId":"list-1","title":"Call"}}"#, ["title=Call", "due=", "listId=list-1", "notes="]),
        (#"{"kind":"file.create","args":{"root":"r","path":"notes/2026/plan.md","content":"Lorem"}}"#, ["path=plan.md", "content=Lorem"]),
        (move, ["toPath=projects/2026"]),
        (#"{"kind":"file.move","args":{"root":"notes","path":"a/plan.md","toPath":"plan.md"}}"#, ["toPath="]),
        (#"{"kind":"things.add_todo","args":{"title":"Pay rent","tags":["home","money"],"deadline":"2026-12-01"}}"#,
         ["title=Pay rent", "notes=", "when=", "deadline=2026-12-01", "tags=[home|money]", "checklist=[]"]),
        (#"{"kind":"things.add_project","args":{"title":"Move","area":"Home"}}"#,
         ["title=Move", "notes=", "when=", "deadline=", "tags=[]", "area=Home"]),
        (#"{"kind":"things.schedule_todo","args":{"id":"t","when":"2026-12-05"}}"#, ["when=2026-12-05"]),
        (#"{"kind":"things.update_todo","args":{"id":"t","list":"Inbox"}}"#,
         ["title=", "notes=", "when=", "deadline=", "tags=[]", "list=Inbox", "project=", "area="]),
    ]

    /// A payload, and the keys of the fields it gets.
    static let leftOut: [(String, [String])] = [
        (#"{"kind":"email.trash","args":{"messageIds":["m"]}}"#, []),
        (#"{"kind":"things.complete_todo","args":{"id":"t"}}"#, []),
        (#"{"kind":"calendar.create","args":{"start":"soon","end":5,"guests":"pm@example.invalid"}}"#, []),
        (#"{"kind":"email.draft","args":{"to":"a@example.invalid","cc":[7]}}"#, ["bcc"]),
        (#"{"kind":"file.move","args":{"path":"a/plan.md","toPath":"b/plan.md"}}"#, []),
        (#"{"kind":"things.add_project","args":{"title":"x","deadline":"tomorrow","tags":"home"}}"#, ["title", "notes", "when", "area"]),
    ]
}

struct EditFormTests {
    private func formFields(_ payload: String, _ zone: String = "UTC") throws -> [EditField] {
        EditForm.fields(of: try editJSON(payload), in: try editZone(zone))
    }

    private func edited(_ payload: String, _ values: [String: EditValue], _ zone: String = "UTC") throws -> JSONValue {
        EditForm.edited(try editJSON(payload), values: values, in: try editZone(zone))
    }

    private func shown(_ fields: [EditField]) -> [String] {
        fields.map { field in
            switch field.initial {
            case .text(let text): "\(field.key)=\(text)"
            case .list(let items): "\(field.key)=[\(items.joined(separator: "|"))]"
            case .flag(let isOn): "\(field.key)=\(isOn)"
            }
        }
    }

    // MARK: What can be changed

    @Test("each kind offers its designed fields, with what the payload holds", arguments: EditCases.offered)
    func offered(payload: String, expected: [String]) throws {
        #expect(shown(try formFields(payload)) == expected)
    }

    @Test("what a form can't show gets no field, and a kind with no form gets none", arguments: EditCases.leftOut)
    func leftOut(payload: String, expected: [String]) throws {
        #expect(try formFields(payload).map(\.key) == expected)
    }

    @Test("only a to-do or project being added offers This evening", arguments: [
        ("things.add_todo", true), ("things.add_project", true), ("things.update_todo", false), ("things.schedule_todo", false),
    ])
    func evening(kind: String, expected: Bool) throws {
        let when = try formFields(#"{"kind":"\#(kind)","args":{"id":"t","title":"x","when":"today"}}"#).first { $0.key == "when" }
        #expect(when?.offersEvening == expected)
    }

    // MARK: What is sent

    @Test("changed values go in, and everything else stays exactly as it was")
    func keepsTheRest() throws {
        #expect(try edited(EditCases.send, ["to": .list(["d@example.invalid"]), "body": .text("Hi")]) == editJSON(#"""
        {"kind":"email.send","args":{"to":["d@example.invalid"],"cc":["c@example.invalid"],"subject":"Quote","body":"Hi",
        "draftId":"draft-1"}}
        """#))
        #expect(try edited(EditCases.sendFrom, ["subject": .text("New")]) == editJSON(#"""
        {"kind":"email.send","connector":"gmail","from":"owner@Example.invalid","sensitivity":"sensitive",
        "args":{"to":["a@example.invalid"],"subject":"New","body":"Hello"}}
        """#))
    }

    @Test("another account changes the connector and the address together")
    func account() throws {
        #expect(try edited(EditCases.sendFrom, ["from": .text("proton-mail:owner@proton.example.invalid")]) == editJSON(#"""
        {"kind":"email.send","connector":"proton-mail","from":"owner@proton.example.invalid","sensitivity":"sensitive",
        "args":{"to":["a@example.invalid"],"subject":"Quote","body":"Hello"}}
        """#))
    }

    @Test("an emptied optional value is taken out, and an emptied list of people or tags is sent empty")
    func emptied() throws {
        let todo = #"""
        {"kind":"things.update_todo","args":{"id":"t","notes":"Old","when":"today","deadline":"2026-12-01","tags":["home"]}}
        """#
        let values: [String: EditValue] = ["notes": .text(""), "when": .text(""), "deadline": .text(""), "tags": .list([])]
        #expect(try edited(todo, values) == editJSON(#"{"kind":"things.update_todo","args":{"id":"t","tags":[]}}"#))
        let list = #"{"kind":"things.add_todo","args":{"title":"Trip","checklist":["passport"]}}"#
        #expect(try edited(list, ["checklist": .list([])]) == editJSON(#"{"kind":"things.add_todo","args":{"title":"Trip"}}"#))
        #expect(try edited(EditCases.send, ["cc": .list([])])["args"]?["cc"]?.items?.isEmpty == true)
    }

    @Test("a renamed new file keeps its folder, and a moved file keeps its name")
    func paths() throws {
        let create = #"{"kind":"file.create","args":{"path":"notes/2026/plan.md","content":"Lorem"}}"#
        #expect(try edited(create, ["path": .text("v2.md")])["args"]?["path"]?.string == "notes/2026/v2.md")
        let flat = #"{"kind":"file.create","args":{"path":"plan.md","content":"Lorem"}}"#
        #expect(try edited(flat, ["path": .text("v2.md")])["args"]?["path"]?.string == "v2.md")
        #expect(try edited(EditCases.move, ["toPath": .text("a/b")]) == editJSON(#"""
        {"kind":"file.move","args":{"root":"notes","path":"inbox/plan.md","toPath":"a/b/plan.md"}}
        """#))
        #expect(try edited(EditCases.move, ["toPath": .text("")])["args"]?["toPath"]?.string == "plan.md")
    }

    // MARK: Times

    @Test("a time shows on the owner's clock, and only a changed one is written again, with that clock's offset")
    func times() throws {
        #expect(Array(shown(try formFields(EditCases.event, "America/New_York")).prefix(2)) == ["start=2026-11-01T09:00", "end=2026-11-01T10:00"])
        let args = try edited(EditCases.event, ["end": .text("2026-11-01T11:30")], "America/New_York")["args"]
        #expect(args?["start"]?.string == "2026-11-01T14:00:00Z")
        #expect(args?["end"]?.string == "2026-11-01T11:30:00-05:00")
    }

    @Test("a local time is written with the offset of its own date", arguments: [
        ("America/New_York", "2026-07-15T09:00", "2026-07-15T09:00:00-04:00"),
        ("America/New_York", "2026-12-15T09:00", "2026-12-15T09:00:00-05:00"),
        ("Asia/Kolkata", "2026-07-15T09:00", "2026-07-15T09:00:00+05:30"),
        ("America/St_Johns", "2026-12-15T09:00", "2026-12-15T09:00:00-03:30"),
        ("UTC", "tomorrow", "tomorrow"),
    ])
    func stamps(zone: String, local: String, expected: String) throws {
        #expect(EditTime.stamp(local: local, in: try editZone(zone)) == expected)
    }

    @Test("days are counted across months and leap years, and a day that does not exist is none")
    func days() {
        #expect(EditTime.day("2026-10-31", adding: 1) == "2026-11-01")
        #expect(EditTime.day("2028-03-01", adding: -1) == "2028-02-29")
        #expect(!EditTime.isDay("2026-02-29"))
        #expect(!EditTime.isDay("today"))
    }

    @Test("an all-day event shows its dates as written, whatever the clock", arguments: ["America/Los_Angeles", "Asia/Tokyo"])
    func allDayDates(zone: String) throws {
        let fields = try formFields(EditCases.appleAllDay, zone)
        #expect(Array(shown(fields)[1...3]) == ["start=2026-11-01T00:00", "end=2026-11-03T00:00", "allDay=true"])
        let end = try #require(fields.first { $0.key == "end" })
        // Apple's end is the day after the last one.
        #expect(EditForm.shownDay(end, end.initial.text) == "2026-11-02")
        let picked = EditForm.picking("2026-11-04", for: end, in: end.initial.text)
        #expect(try edited(EditCases.appleAllDay, ["end": .text(picked)], zone)["args"]?["end"]?.string == "2026-11-05T00:00:00Z")
        #expect(try edited(EditCases.appleAllDay, ["end": .text(picked)], zone)["args"]?["start"]?.string == "2026-11-01T00:00:00Z")
    }

    @Test("an all-day invitation keeps the day that is picked, whatever the clock")
    func allDayInvitation() throws {
        let trip = #"""
        {"kind":"calendar.create","args":{"entity":"personal","title":"Trip","start":"2026-11-01T00:00:00Z",
        "end":"2026-11-02T00:00:00Z","allDay":true}}
        """#
        let fields = try formFields(trip, "Asia/Tokyo")
        #expect(shown(fields) == ["start=2026-11-01T00:00", "end=2026-11-02T00:00"])
        let end = try #require(fields.last)
        #expect(EditForm.shownDay(end, end.initial.text) == "2026-11-02")
        #expect(try edited(trip, ["end": .text(EditForm.picking("2026-11-03", for: end, in: end.initial.text))], "Asia/Tokyo")["args"]?["end"]?.string
            == "2026-11-03T00:00:00Z")
    }

    @Test("All day on makes a one-day event the gate accepts, and off again gives the same times back")
    func switching() throws {
        let fields = try formFields(EditCases.appleTimed, "America/New_York")
        let on = EditForm.switching(allDay: true, fields, values: [:])
        #expect(try edited(EditCases.appleTimed, on, "America/New_York") == editJSON(#"""
        {"kind":"apple.event_create","args":{"calendarId":"cal-home","title":"Dentist","start":"2026-11-01T00:00:00Z",
        "end":"2026-11-02T00:00:00Z","allDay":true,"notes":"Bring the card"}}
        """#))
        let off = EditForm.switching(allDay: false, fields, values: on)
        #expect(try edited(EditCases.appleTimed, off, "America/New_York") == editJSON(EditCases.appleTimed))
    }

    @Test("All day off gives both ends a time on the owner's clock")
    func switchingOff() throws {
        let args = try edited(EditCases.appleAllDay, [
            "allDay": .flag(false), "end": .text("2026-11-01T10:00"),
        ], "America/New_York")["args"]
        #expect(args?["allDay"]?.bool == false)
        #expect(args?["start"]?.string == "2026-11-01T00:00:00-04:00")
        #expect(args?["end"]?.string == "2026-11-01T10:00:00-05:00")
    }

    // MARK: Domains

    @Test("each domain is a choice right after the recipients, but not a mail provider's")
    func domainFields() throws {
        #expect(try formFields(EditCases.domains).map(\.key)
            == ["from", "to", "cc", "bcc", "domain:example.com", "domain:example.org", "subject", "body"])
    }

    @Test("a changed domain is the only thing that moves")
    func domainChange() throws {
        let expected = EditCases.domains.replacingOccurrences(of: #"example.com","kind":"business"#, with: #"example.com","kind":"personal"#)
        #expect(try edited(EditCases.domains, ["domain:example.com": .text("personal")]) == editJSON(expected))
    }

    @Test("a domain leaves with its last recipient, a typed one is not answered for, and a provider can't be changed")
    func domainsFollowRecipients() throws {
        let values: [String: EditValue] = ["to": .list(["dee@example.net"]), "domain:mail.example": .text("business")]
        #expect(try edited(EditCases.domains, values)["recipientDomains"] == editJSON(#"""
        [{"domain":"mail.example","kind":"provider"},{"domain":"example.org","kind":"personal"}]
        """#))
        let gone = try edited(EditCases.domains, ["to": .list(["dee@example.net"]), "cc": .list([])])
        #expect(gone["recipientDomains"] == nil)
    }

    // MARK: What came back

    @Test("what the gate stored holds the changes, unless one of them is not there")
    func holds() throws {
        let original = try editJSON(EditCases.send)
        let sent = try edited(EditCases.send, ["cc": .list([]), "body": .text("Hi")])
        let withoutEmpty = try editJSON(#"""
        {"kind":"email.send","connector":"gmail","args":{"to":["a@example.invalid","b@example.invalid"],"subject":"Quote",
        "body":"Hi","draftId":"draft-1"}}
        """#)
        #expect(EditForm.holds(withoutEmpty, changesOf: sent, to: original))
        #expect(!EditForm.holds(original, changesOf: sent, to: original))
    }
}
