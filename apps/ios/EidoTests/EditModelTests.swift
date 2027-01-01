import Foundation
import Testing

@testable import Eido

@MainActor
struct EditModelTests {
    private static let mail = #"""
    {"args":{"body":"Hello","subject":"Hi","to":["Moreau, Ada <ada@example.com>"]},"kind":"email.draft"}
    """#
    private static let todo = #"{"args":{"checklist":["passport"],"tags":["home"],"title":"Trip"},"kind":"things.add_todo"}"#

    private func openModel(
        _ payload: String, server: EditServer = EditServer(), refused: Counter = Counter()
    ) throws -> EditModel {
        EditModel(
            session: try editSession(server.transport, refused: refused), approval: try editChecked(payload), zone: .gmt)
    }

    private func formField(_ key: String, _ model: EditModel) throws -> EditField {
        try #require(model.fields.first { $0.key == key })
    }

    // MARK: Lists

    @Test("a new address leaves the others as they are, commas and all, and an empty row is not sent")
    func addresses() throws {
        let model = try openModel(Self.mail)
        let to = try formField("to", model)
        let row = model.addRow(to)
        #expect(!model.hasEdits)
        model.setRow(to, row, " kai@example.org ")
        #expect(model.value(to).list == ["Moreau, Ada <ada@example.com>", "kai@example.org"])
        model.removeRow(to, row)
        #expect(!model.hasEdits)
    }

    @Test("several addresses pasted into one row count as several")
    func pasted() throws {
        let model = try openModel(Self.mail)
        let cc = try formField("cc", model)
        model.setRow(cc, model.addRow(cc), "kai@example.org, bea@example.com")
        #expect(model.value(cc).list == ["kai@example.org", "bea@example.com"])
    }

    @Test("return in a checklist item opens the next one below it")
    func nextItem() throws {
        let model = try openModel(Self.todo)
        let checklist = try formField("checklist", model)
        let first = try #require(model.rows["checklist"]?.first)
        _ = model.addRow(checklist)
        let next = try #require(model.setRow(checklist, first.id, "passport\n"))
        #expect(model.rows["checklist"]?.map(\.text) == ["passport", "", ""])
        #expect(model.rows["checklist"]?[1].id == next)
        #expect(model.setRow(checklist, next, "\n") == nil)
    }

    @Test("a tag that was typed but not added is saved with the others")
    func typedTag() async throws {
        let server = EditServer()
        let model = try openModel(Self.todo, server: server)
        model.tagDraft = "home, boat"
        #expect(model.canSave)
        #expect(await model.save() != nil)
        #expect(server.writes.first?.body["intent"]?["args"]?["tags"]?.strings == ["home", "boat"])
    }

    // MARK: When and dates

    @Test("a schedule offers today, this evening, someday and a day, and keeps one the form does not have")
    func when() throws {
        let model = try openModel(#"{"args":{"id":"t","when":"tomorrow"},"kind":"things.schedule_todo"}"#)
        let when = try formField("when", model)
        #expect(model.whenOptions(when).map(\.label) == ["Today", "Someday", "Tomorrow", "Pick a date"])
        model.setWhen(when, "someday")
        #expect(model.value(when).text == "someday")
        let adding = try openModel(Self.todo)
        #expect(adding.whenOptions(try formField("when", adding)).map(\.label)
            == ["None", "Today", "This evening", "Someday", "Pick a date"])
    }

    @Test("a picked day is written as that day, and an all-day event's last day as Apple's end")
    func pickedDays() throws {
        let date = try #require(ISODate.parse("2026-12-05T00:00:00Z"))
        let todo = try openModel(Self.todo)
        let deadline = try formField("deadline", todo)
        todo.setDate(deadline, date)
        #expect(todo.value(deadline).text == "2026-12-05")

        let event = try openModel(#"""
        {"args":{"allDay":true,"calendarId":"c","end":"2026-12-04T00:00:00Z","start":"2026-12-03T00:00:00Z","title":"Trip"},"kind":"apple.event_create"}
        """#)
        let end = try formField("end", event)
        #expect(event.label(end) == "Last day")
        #expect(event.date(end) == ISODate.parse("2026-12-03T00:00:00Z"))
        event.setDate(end, date)
        #expect(event.date(end) == date)
        #expect(event.value(end).text == "2026-12-06T00:00")
    }

    // MARK: Saving

    @Test("saving sends the whole changed proposal and hands back the new one, with nothing signed")
    func saves() async throws {
        let server = EditServer()
        let signer = SoftwareSigner(hasKey: true)
        let model = EditModel(
            session: try editSession(server.transport, signer: signer), approval: try editChecked(Self.mail), zone: .gmt)
        #expect(!model.canSave)
        model.setLine(try formField("subject", model), "Slides\nfor Thursday\n")
        let saved = try #require(await model.save())
        #expect(server.writes.map(\.path) == ["/api/gate/approvals/edit-1/edit"])
        #expect(server.writes.first?.body == (try editJSON(#"""
        {"intent":{"kind":"email.draft","args":{"to":["Moreau, Ada <ada@example.com>"],"subject":"Slides for Thursday","body":"Hello"}}}
        """#)))
        #expect(saved.intentId == "edit-2")
        #expect(signer.signCount == 0)
    }

    @Test("a proposal kept differently is not handed back as if it were what was written")
    func keptDifferently() async throws {
        let server = EditServer()
        server.store(#"{"args":{"body":"Hello","subject":"Other","to":["ada@example.com"]},"kind":"email.draft"}"#)
        let model = try openModel(Self.mail, server: server)
        model.setLine(try formField("subject", model), "Slides")
        #expect(await model.save() == nil)
        #expect(model.savedDifferently?.args["subject"]?.string == "Other")
        #expect(!model.canSave)
    }

    @Test("a problem beside a field holds back the save")
    func blocked() async throws {
        let server = EditServer()
        let model = try openModel(Self.mail, server: server)
        model.set(try formField("body", model), to: .text(""))
        #expect(!model.canSave)
        #expect(await model.save() == nil)
        #expect(server.writes.isEmpty)
    }

    @Test("a refusal says what it means for the changes", arguments: [
        (409, "tier_changed", false, "This change needs a different kind of approval, so it was not saved. Turn it down and ask again."),
        (422, "invalid_request", false, "eido could not accept these changes. Check each one and save again."),
        (403, "forbidden", true, "eido does not allow changes to this one."),
        (409, "already_decided", true, "This was already decided."),
    ])
    func refusals(status: Int, code: String, isLocked: Bool, message: String) async throws {
        let server = EditServer()
        server.refuse("edit", status: status, code: code)
        let model = try openModel(Self.mail, server: server)
        let subject = try formField("subject", model)
        model.setLine(subject, "Slides")
        #expect(await model.save() == nil)
        #expect(model.refusal?.message == message)
        #expect(model.canSave == !isLocked)
        #expect(model.value(subject).text == "Slides")
    }

    @Test("no answer keeps the changes, and a second try that finds it decided says it may be saved")
    func noAnswer() async throws {
        let server = EditServer()
        server.silence("edit")
        let model = try openModel(Self.mail, server: server)
        model.setLine(try formField("subject", model), "Slides")
        #expect(await model.save() == nil)
        #expect(model.refusal == EditRefusal.noAnswer)
        #expect(model.canSave)
        server.silence("edit", false)
        server.refuse("edit", status: 409, code: "already_decided")
        #expect(await model.save() == nil)
        #expect(model.refusal?.message == "Your change may already be saved. Look in Waiting for you.")
    }

    @Test("an ended session is checked")
    func endedSession() async throws {
        let server = EditServer()
        server.refuse("edit", status: 401, code: "unauthenticated")
        let refused = Counter()
        let model = try openModel(Self.mail, server: server, refused: refused)
        model.setLine(try formField("subject", model), "Slides")
        #expect(await model.save() == nil)
        #expect(refused.value == 1)
    }

    @Test("neighbouring fields of one group share a section")
    func sections() throws {
        let fields = EditForm.fields(of: try editJSON(#"""
        {"kind":"calendar.create","args":{"start":"2026-11-01T14:00:00Z","end":"2026-11-01T15:00:00Z","guests":[],"description":"x"}}
        """#), in: .gmt)
        #expect(EditSection.of(fields).map { $0.fields.map(\.key) } == [["start", "end"], ["guests"], ["description"]])
    }
}
