import Foundation
import Testing

@testable import Eido

struct EditCheckTests {
    private static let mail = #"{"kind":"email.send","args":{"to":["Ada"],"subject":"Hi","body":"Hello"}}"#
    private static let event = #"""
    {"kind":"apple.event_create","args":{"calendarId":"c","title":"Dentist","start":"2026-11-01T14:00:00Z",
    "end":"2026-11-01T15:00:00Z","allDay":false}}
    """#

    /// The problem beside `key` once `values` are in the form, on a UTC clock.
    private func problem(_ payload: String, _ key: String, _ values: [String: EditValue]) throws -> String? {
        let read = try editJSON(payload)
        let fields = EditForm.fields(of: read, in: .gmt)
        let field = try #require(fields.first { $0.key == key })
        return EditCheck.problem(
            with: field, among: fields, values: values,
            allDay: EditForm.isAllDay(fields, values: values, payload: read), in: .gmt)
    }

    @Test("a new address has to be a whole one, and an email needs someone to go to")
    func addresses() throws {
        #expect(try problem(Self.mail, "to", ["to": .list(["Ada", "bea@example.com"])]) == nil)
        #expect(try problem(Self.mail, "to", ["to": .list(["bea@"])]) == "\u{201C}bea@\u{201D} is not a full email address.")
        #expect(try problem(Self.mail, "to", ["to": .list([])]) == "Add at least one address.")
        #expect(try problem(Self.mail, "cc", ["cc": .list(["cy"])]) == "\u{201C}cy\u{201D} is not a full email address.")
    }

    @Test("a message can't be empty, a subject can, and both have a length")
    func text() throws {
        #expect(try problem(Self.mail, "body", ["body": .text(" \n")]) == "This can't be empty.")
        #expect(try problem(Self.mail, "subject", ["subject": .text("")]) == nil)
        #expect(try problem(Self.mail, "subject", ["subject": .text(String(repeating: "a", count: 200))]) == nil)
        #expect(try problem(Self.mail, "subject", ["subject": .text(String(repeating: "a", count: 201))])
            == "This is too long. The most is 200 characters.")
    }

    @Test("a file name can't lead to another folder", arguments: ["../plan.md", ".."])
    func fileName(name: String) throws {
        let rename = #"{"kind":"file.rename","args":{"root":"r","path":"a.md","newName":"b.md"}}"#
        #expect(try problem(rename, "newName", ["newName": .text(name)]) != nil)
        let create = #"{"kind":"file.create","args":{"root":"r","path":"n/a.md","content":""}}"#
        #expect(try problem(create, "path", ["path": .text(name)]) != nil)
        #expect(try problem(create, "path", ["path": .text("b.md")]) == nil)
    }

    @Test("an event ends after it starts, and an all-day one lasts at least its first day")
    func order() throws {
        #expect(try problem(Self.event, "end", ["end": .text("2026-11-01T14:00")]) == "The end has to be after the start.")
        #expect(try problem(Self.event, "end", ["start": .text("2026-11-01T14:30")]) == nil)
        let oneDay: [String: EditValue] = ["allDay": .flag(true), "end": .text("2026-11-02T00:00")]
        #expect(try problem(Self.event, "end", oneDay) == nil)
        let none: [String: EditValue] = ["allDay": .flag(true), "end": .text("2026-11-01T00:00")]
        #expect(try problem(Self.event, "end", none) == "The last day is before the first.")
    }
}
