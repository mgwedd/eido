import Foundation
import Testing

@testable import Eido

private let amountRead = #"{"raw":"USD 1200","typed":{"amount_minor":120000,"currency":"USD"}}"#

/// A field, what was read, and how it shows.
private let shownValues: [(String, String, String)] = [
    ("amount", amountRead, "$1,200.00"),
    ("due_date", #"{"raw":"01.04.2026","typed":"2026-04-01"}"#, "April 1, 2026"),
    ("party", #"{"raw":"Gale","typed":"Gale Mutual"}"#, "Gale Mutual"),
    ("reference_number", #"{"raw":"A-17"}"#, "A-17"),
    ("due_date", #"{"raw":"next Friday","typed":null}"#, "next Friday"),
]

@MainActor
struct ConfirmFieldTests {
    private static let english = Locale(identifier: "en_US")
    private static let confirmPath = "/api/core/extractions/42/confirm"
    private static let tapPath = "/api/gate/intents/tap"
    private static let decisionPath = "/api/gate/approvals/edit-1/decision"

    private func payload(_ field: String, _ value: String, kind: String = "confirm.field") -> String {
        #"""
        {"kind":"\#(kind)","args":{"extractionId":"42","field":"\#(field)","value":\#(value),
        "source":{"docSha256":"doc-1","start":28,"end":40,"page":1,"line":2},"confidence":0.71,"threshold":0.8,
        "documentTitle":"Boat insurance.pdf"}}
        """#
    }

    private func parsed(_ name: String, _ value: String) throws -> ConfirmField {
        try #require(ConfirmField(try editChecked(payload(name, value))))
    }

    private func openModel(
        _ name: String, _ value: String, server: EditServer, signer: SoftwareSigner = SoftwareSigner(hasKey: true),
        confirm: String? = "tap"
    ) throws -> ConfirmFieldModel {
        let text = payload(name, value)
        let approval = try editChecked(text, confirm: confirm)
        server.hold(text, confirm: confirm)
        return ConfirmFieldModel(
            session: try editSession(server.transport, signer: signer), approval: approval,
            field: try #require(ConfirmField(approval)))
    }

    // MARK: What it shows

    @Test("the value reads as people write it", arguments: shownValues)
    func value(name: String, value: String, expected: String) throws {
        #expect(try parsed(name, value).value(locale: Self.english) == expected)
    }

    @Test("what the document says is written out before it is drawn")
    func words() throws {
        let hostile = #"""
        {"kind":"confirm.field","args":{"extractionId":"42","field":"party","value":{"raw":"Gale\u200b\nMutual","typed":"Gale\u202eMutual"},
        "source":{"docSha256":"doc-1"},"confidence":0.71,"threshold":0.8,"documentTitle":"Boat\u2066.pdf","contextSources":["mail\n","notes"]}}
        """#
        let words = ConfirmFieldWords(try #require(ConfirmField(try editChecked(hostile))), locale: Self.english)
        #expect(words.value == "Gale[U+202E]Mutual")
        #expect(words.raw == "Written \u{201C}Gale[U+200B][U+000A]Mutual\u{201D}")
        #expect(words.document == "Boat[U+2066].pdf")
        #expect(words.alsoUsed == "It also used mail[U+000A], notes.")
        #expect(ConfirmFieldWords(try parsed("reference_number", #"{"raw":"A-17"}"#)).raw == nil)
    }

    @Test("it says where the words stand and how sure eido is")
    func place() throws {
        let field = try parsed("amount", amountRead)
        #expect(field.place == "Page 1, line 2")
        #expect(field.confidence == 71)
        #expect(field.threshold == 80)
        #expect(field.documentId == "doc-1")
    }

    @Test("no other kind of proposal is read as one")
    func otherKind() throws {
        #expect(ConfirmField(try editChecked(payload("amount", amountRead, kind: "email.send"))) == nil)
    }

    // MARK: Confirming

    @Test("confirming sends back what was shown, then closes the card by the hash of it, and signs nothing")
    func confirms() async throws {
        let server = EditServer()
        let signer = SoftwareSigner(hasKey: true)
        let model = try openModel("amount", amountRead, server: server, signer: signer)
        #expect(await model.confirm())
        #expect(server.writes.map(\.path) == [Self.confirmPath, Self.tapPath])
        #expect(try server.writes.first?.body == editJSON(#"{"field":"amount","shown":\#(amountRead)}"#))
        let hash = editHash(payload("amount", amountRead))
        #expect(try server.writes.last?.body == editJSON(
            #"{"items":[{"intentId":"edit-1","payloadHash":"\#(hash)"}]}"#))
        #expect(signer.signCount == 0)
    }

    @Test("a card whose document was flagged is closed with a signature")
    func flagged() async throws {
        let server = EditServer()
        let signer = SoftwareSigner(hasKey: true)
        let model = try openModel("amount", amountRead, server: server, signer: signer, confirm: "passkey")
        #expect(await model.confirm())
        #expect(server.writes.map(\.path) == [Self.confirmPath, Self.decisionPath])
        #expect(server.writes.last?.body["nonce"]?.string == "n-again")
        #expect(server.writes.last?.body["assertion"]?.members != nil)
        #expect(signer.signCount == 1)
    }

    @Test("invariant: nothing is saved or approved once the question is not the one on screen", arguments: [false, true])
    func changedQuestion(isCorrecting: Bool) async throws {
        let server = EditServer()
        let signer = SoftwareSigner(hasKey: true)
        let model = try openModel("amount", amountRead, server: server, signer: signer)
        model.isCorrecting = isCorrecting
        if isCorrecting { model.text = "$1,500.00" }
        server.hold(payload("amount", amountRead.replacingOccurrences(of: "120000", with: "990000")), confirm: "tap")
        #expect(await model.confirm() == false)
        #expect(server.writes.isEmpty)
        #expect(signer.signCount == 0)
        #expect(model.problem == ConfirmFieldProblem(
            message: "This changed since you opened it. Nothing was saved.", asksToRead: true))
    }

    @Test("a question that changed once the value was saved is not approved, and says what was saved")
    func changedOnceSaved() async throws {
        let server = EditServer()
        server.silence("tap")
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm() == false)
        server.silence("tap", false)
        server.hold(payload("amount", amountRead.replacingOccurrences(of: "120000", with: "990000")), confirm: "tap")
        #expect(await model.confirm() == false)
        #expect(server.writes.map(\.path) == [Self.confirmPath, Self.tapPath])
        #expect(model.problem == ConfirmFieldProblem(
            message: "The value is saved, but this card changed since you opened it. Read it again.", asksToRead: true))
    }

    @Test("nothing is saved while the gate can't be asked")
    func noAnswerBefore() async throws {
        let server = EditServer()
        let model = try openModel("amount", amountRead, server: server)
        server.silence("nonce")
        #expect(await model.confirm() == false)
        #expect(server.writes.isEmpty)
        #expect(model.problem == ConfirmFieldProblem(message: "Can't reach your Mac. Nothing was saved."))
    }

    @Test("a correction is sent as it was typed, and a due date as its day")
    func corrects() async throws {
        let server = EditServer()
        let amount = try openModel("amount", amountRead, server: server)
        amount.isCorrecting = true
        #expect(amount.text == "$1,200.00")
        amount.text = " $1,500.00 "
        #expect(await amount.confirm())
        #expect(try server.writes.first?.body == editJSON(#"{"field":"amount","value":"$1,500.00"}"#))

        let dates = EditServer()
        let due = try openModel("due_date", #"{"raw":"01.04.2026","typed":"2026-04-01"}"#, server: dates)
        due.isCorrecting = true
        due.date = try #require(ISODate.parse("2026-12-05T00:00:00Z"))
        #expect(due.confirmTitle(locale: Self.english) == "Save December 5, 2026")
        #expect(await due.confirm())
        #expect(try dates.writes.first?.body == editJSON(#"{"field":"due_date","value":"2026-12-05"}"#))
    }

    @Test("a correction that changes nothing confirms what was read")
    func sameValue() async throws {
        let server = EditServer()
        let model = try openModel("amount", amountRead, server: server)
        model.isCorrecting = true
        #expect(await model.confirm())
        #expect(try server.writes.first?.body == editJSON(#"{"field":"amount","shown":\#(amountRead)}"#))
    }

    @Test("a date eido could not read starts with the correction open")
    func notUnderstood() throws {
        let model = try openModel("due_date", #"{"raw":"next Friday"}"#, server: EditServer())
        #expect(model.isCorrecting)
        model.isCorrecting = false
        #expect(model.confirmTitle() == "Keep it as written")
    }

    // MARK: When it does not finish

    @Test("a value the Mac can't read leaves the card open and says how to write it")
    func invalid() async throws {
        let server = EditServer()
        server.refuse("confirm", status: 422, code: "invalid")
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm() == false)
        #expect(model.problem?.message == "eido could not read that amount. Write US dollars, such as $1,250.00.")
        #expect(server.writes.map(\.path) == [Self.confirmPath])
    }

    @Test("a value that changed on the Mac is not confirmed, and can be corrected or the card cleared")
    func changedMeanwhile() async throws {
        let server = EditServer()
        server.refuse("confirm", status: 409, code: "value_changed")
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm() == false)
        #expect(!model.isSaved)
        #expect(server.writes.map(\.path) == [Self.confirmPath])
        #expect(model.problem == ConfirmFieldProblem(
            message: "eido has another value here by now, so nothing was confirmed. Correct it, or clear this card.",
            canClear: true))
    }

    @Test("when the card did not close, trying again only closes it")
    func cardStaysOpen() async throws {
        let server = EditServer()
        server.silence("tap")
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm() == false)
        #expect(model.isSaved)
        #expect(model.problem?.message
            == "The value is saved, but this card may still be open. Try again to close it.")
        server.silence("tap", false)
        #expect(await model.confirm())
        #expect(server.writes.map(\.path) == [Self.confirmPath, Self.tapPath, Self.tapPath])
    }

    @Test("going back to what was read, after a correction got no answer, says the value outright")
    func backToAsRead() async throws {
        let server = EditServer()
        server.silence("confirm")
        let model = try openModel("amount", amountRead, server: server)
        model.isCorrecting = true
        model.text = "$1,500.00"
        #expect(await model.confirm() == false)
        server.silence("confirm", false)
        model.isCorrecting = false
        #expect(await model.confirm())
        // Core may have kept the correction, and then it would refuse what the card showed.
        #expect(try server.writes[1].body == editJSON(#"{"field":"amount","value":"$1,200.00"}"#))
    }

    @Test("a card decided while its value was saved is done")
    func decidedMeanwhile() async throws {
        let server = EditServer()
        server.close(onceSaved: true)
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm())
        #expect(server.writes.map(\.path) == [Self.confirmPath, Self.tapPath])
    }

    @Test("a card decided before the press saves nothing, and can be cleared")
    func decidedBefore() async throws {
        let server = EditServer()
        let model = try openModel("amount", amountRead, server: server)
        server.close()
        #expect(await model.confirm() == false)
        #expect(server.writes.isEmpty)
        #expect(model.problem == ConfirmFieldProblem(
            message: "This is no longer waiting. Nothing was saved.", canClear: true))
        #expect(await model.clear())
    }

    @Test("a reading that is gone can only be cleared, which turns the card down")
    func gone() async throws {
        let server = EditServer()
        server.refuse("confirm", status: 404, code: "not_found")
        let model = try openModel("amount", amountRead, server: server)
        #expect(await model.confirm() == false)
        #expect(model.problem?.canClear == true)
        #expect(await model.clear())
        #expect(try server.writes.last?.body == editJSON(#"{"intentId":"edit-1","decision":"rejected","reasonCode":"not_needed"}"#))
    }
}
