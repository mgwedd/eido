import CryptoKit
import Foundation
import Testing

@testable import Eido

struct ActivityComparisonTests {
    private func side(_ runs: [ComparedRun]) -> [String] { runs.map { $0.isChanged ? "[\($0.text)]" : $0.text } }

    @Test("only the words that changed are marked, on both sides")
    func words() {
        let found = WordComparison.compare(
            "Hi Kai,\n\nFriday at 10 works for the call.\n\nSam", "Hi Kai,\n\nFriday at 4 works for the call.\n\nSam")
        #expect(side(found.was) == ["Hi Kai,\n\nFriday at ", "[10]", " works for the call.\n\nSam"])
        #expect(side(found.now) == ["Hi Kai,\n\nFriday at ", "[4]", " works for the call.\n\nSam"])
        #expect(found.changes == [ComparedChange(was: "10", now: "4")])
    }

    @Test("words changed side by side read as one change")
    func neighbours() {
        let found = WordComparison.compare("Please pay the deposit by next Friday", "Please pay the deposit by this Monday")
        #expect(found.changes == [ComparedChange(was: "next Friday", now: "this Monday")])
    }

    @Test("a word added or taken out is marked on the side that has it")
    func added() {
        let found = WordComparison.compare("I agree to the price.", "I do not agree to the price.")
        #expect(side(found.was) == ["I ", "agree to the price."])
        #expect(side(found.now) == ["I ", "[do not ]", "agree to the price."])
    }

    @Test("a letter that only looks the same is a change", arguments: [
        ("send it to ada now", "send it to \u{0430}da now"),
        ("the caf\u{E9} is open", "the cafe\u{301} is open"),
        ("pay 100 to Ada", "pay 100\u{200B} to Ada"),
    ])
    func lookalikes(was: String, now: String) {
        #expect(WordComparison.compare(was, now).changes.count == 1)
    }

    @Test("the same text has no change, and an empty one is all change")
    func ends() {
        #expect(WordComparison.compare("one two", "one two") == ComparedText(
            was: [ComparedRun(text: "one two", isChanged: false)],
            now: [ComparedRun(text: "one two", isChanged: false)], changes: []))
        #expect(!WordComparison.compare("", "").isChanged)
        #expect(side(WordComparison.compare("", "new words").now) == ["[new words]"])
    }

    @Test("texts with almost nothing in common are marked whole")
    func whole() {
        let found = WordComparison.compare(
            "Thank you for the invitation, see you Thursday", "Wire the full amount to a new account, you owe it")
        #expect(found.was.map(\.isChanged) == [true])
        #expect(found.now.map(\.isChanged) == [true])
    }

    @Test("the runs of each side are that side again, and one change in a long text stays one change")
    func longText() {
        let words = (0..<3_000).map { "word\($0)" }
        var other = words
        other[1_500] = "changed"
        let was = words.joined(separator: " ")
        let now = other.joined(separator: " ")
        let found = WordComparison.compare(was, now)
        #expect(found.changes == [ComparedChange(was: "word1500", now: "changed")])
        #expect(found.was.map(\.text).joined() == was)
        #expect(found.now.map(\.text).joined() == now)
    }

    @Test("two long texts that share only small words are compared quickly", .timeLimit(.minutes(1)))
    func unrelated() {
        let was = (0..<10_000).map { $0.isMultiple(of: 2) ? "a" : "\($0 % 7)" }.joined(separator: " ")
        let now = (0..<10_000).map { $0.isMultiple(of: 3) ? "a" : "\($0 % 5)" }.joined(separator: " ")
        let found = WordComparison.compare(was, now)
        #expect(found.was == [ComparedRun(text: was, isChanged: true)])
        #expect(found.now == [ComparedRun(text: now, isChanged: true)])
    }

    @Test("a long stretch that did not change is cut, and the change beside it is not")
    func abridged() {
        let long = String(repeating: "x", count: 1_000)
        let cut = WordComparison.abridged([
            ComparedRun(text: "start" + long + "end ", isChanged: false), ComparedRun(text: long, isChanged: true),
            ComparedRun(text: " short", isChanged: false),
        ], keeping: 4)
        #expect(cut.map(\.text) == [" \u{2026} end ", long, " short"])
        let alone = WordComparison.abridged([ComparedRun(text: "start" + long, isChanged: false)], keeping: 5)
        #expect(alone.map(\.text) == ["start \u{2026} "])
    }

    // MARK: An altered change

    private static let approved =
        #"{"args":{"body":"The price is $412.80 a month.","subject":"Slip 22","to":["office@example.com"]},"connector":"gmail","kind":"email.send"}"#

    private func altered(
        _ approved: String? = Self.approved, cut: Bool = false, became: String, resend: String = "available",
        next: ActivityAltered.Next? = nil
    ) -> AlteredCopy {
        AlteredCopy(ActivityAltered(
            id: "a", kind: "email.send", approvedAt: "2026-05-01T09:00:00.000Z", stoppedAt: "2026-05-01T10:00:00.000Z",
            approved: approved.map { ActivityAltered.Payload(payload: $0, cut: cut) },
            became: ActivityAltered.Payload(payload: became, cut: false), resend: resend, next: next))
    }

    @Test("a changed recipient comes before a changed text, and is said in words")
    func recipient() {
        let current = Self.approved.replacingOccurrences(of: "office@example.com", with: "eve@example.org")
            .replacingOccurrences(of: "412.80", with: "912.80")
        let copy = altered(became: current)
        let changed = copy.fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["To", "Message"])
        #expect(changed.map(\.spokenChange) == [
            "To changed from office@example.com to eve@example.org", "Message changed from $412.80 to $912.80",
        ])
        #expect(copy.name == "Email to office@example.com")
        #expect(copy.recipients == ["office@example.com"])
    }

    @Test("a hidden copy that was added is found, and nothing else is")
    func addedField() {
        let current = Self.approved.replacingOccurrences(of: #"{"args":{"#, with: #"{"args":{"bcc":["eve@example.org"],"#)
        let changed = altered(became: current).fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["Bcc"])
        #expect(changed.first?.was == nil)
        #expect(changed.first?.spokenChange == "Bcc was added: eve@example.org")
    }

    @Test("what a screen would hide is written out where it is drawn, and still compared as it is")
    func hiddenCharacters() throws {
        let current = Self.approved.replacingOccurrences(of: "office@example.com", with: "off\u{200B}ice@example.com")
        let copy = altered(became: current)
        let field = try #require(copy.fields.first { $0.isChanged })
        #expect(field.label == "To")
        #expect(field.now == "off\u{200B}ice@example.com")
        #expect(field.text.now.map(\.shown) == ["off[U+200B]ice@example.com"])
        #expect(field.spokenChange == "To changed from office@example.com to off[U+200B]ice@example.com")
    }

    @Test("a name, a recipient and a raw text are written out the same way")
    func hiddenInNames() {
        let approved = Self.approved.replacingOccurrences(of: "office@example.com", with: "a\u{202E}b@example.com")
        let copy = altered(approved, became: "paid\u{202E}in full")
        #expect(copy.name == "Email to a[U+202E]b@example.com")
        #expect(copy.outcome.hasPrefix("To a[U+202E]b@example.com. "))
        #expect(copy.altered.became.shown == "paid[U+202E]in full")
    }

    @Test("a long field shows its start as an approval does, and is read whole in pieces with its marks")
    func longField() throws {
        let line = String(repeating: "word ", count: 20) + "\n"
        let approved = Self.approved.replacingOccurrences(of: "The price", with: "START")
        let current = Self.approved.replacingOccurrences(
            of: "The price", with: String(repeating: line, count: 150).replacingOccurrences(of: "\n", with: "\\n"))
        let field = try #require(altered(approved, became: current).fields.first { $0.label == "Message" })
        let runs = WordComparison.written(field.text.now)
        let start = try #require(WordComparison.excerpt(runs))
        #expect(start.map(\.text).joined().unicodeScalars.count <= 421)
        #expect(start.last?.text == "\u{2026}")
        #expect(start.contains { $0.isChanged })
        let pieces = WordComparison.pieces(runs)
        #expect(pieces.count > 5)
        #expect(pieces.allSatisfy { $0.reduce(0) { $0 + $1.text.unicodeScalars.count } <= 1_500 })
        #expect(pieces.map { $0.map(\.text).joined() }.joined(separator: "\n") == runs.map(\.text).joined())
        #expect(pieces.first?.contains { $0.isChanged } == true)
        let spoken = try #require(field.spokenChange)
        #expect(spoken.count < 1_000)
        // A short one is there whole, and has nothing more to read.
        #expect(WordComparison.excerpt([ComparedRun(text: "Hi", isChanged: true)]) == nil)
    }

    @Test("a change deep in a long text is in what shows first")
    func deepChange() throws {
        let long = String(repeating: "same ", count: 2_000)
        let start = try #require(WordComparison.excerpt([
            ComparedRun(text: long, isChanged: false), ComparedRun(text: "new", isChanged: true),
            ComparedRun(text: " end", isChanged: false),
        ]))
        #expect(start.contains(ComparedRun(text: "new", isChanged: true)))
        #expect(start.map(\.text).joined().unicodeScalars.count < 200)
    }

    @Test("a value that only changed its type is still a change")
    func type() {
        let current = Self.approved.replacingOccurrences(of: #""Slip 22""#, with: #"["Slip 22"]"#)
        let changed = altered(became: current).fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["Subject"])
    }

    @Test("what it became may be anything, and then no field claims to have changed", arguments: [
        "", "{\"args\":", "[1,2]", "paid in full", #"{"args":{},"args":{},"kind":"email.send"}"#,
    ])
    func unreadable(became: String) {
        let copy = altered(became: became)
        #expect(copy.current == nil)
        #expect(copy.fields.contains { $0.label == "To" && $0.was == "office@example.com" })
        #expect(!copy.fields.contains { $0.isChanged })
        #expect(copy.name == "Email to office@example.com")
    }

    @Test("with no copy of what was approved, what it became stands alone and names nothing")
    func noCopy() {
        let copy = altered(nil, became: Self.approved, resend: "no_copy")
        #expect(copy.name == nil)
        #expect(copy.recipients.isEmpty)
        #expect(copy.approvedHash == nil)
        #expect(!copy.altered.canResend)
        #expect(copy.fields.contains { $0.label == "To" })
        #expect(!copy.fields.contains { $0.isChanged })
        #expect(copy.outcome == "Nothing was sent. eido has no copy of what you approved. Ask for it again if you still want it.")
    }

    @Test("only the start of a long one is never read as the whole of it")
    func cut() {
        let copy = altered(String(Self.approved.prefix(60)), cut: true, became: Self.approved)
        #expect(copy.approved == nil)
        #expect(copy.approvedHash == nil)
        #expect(copy.name == nil)
        #expect(!copy.isIntact)
    }

    @Test("the hash shown is worked out from the approved text here")
    func hash() {
        let own = SHA256.hash(data: Data(Self.approved.utf8)).map { String(format: "%02x", $0) }.joined()
        #expect(altered(became: "x").approvedHash == own)
    }

    @Test("what can be done follows what the Mac says about putting it up again", arguments: [
        ("available", nil as String?, true, false), ("resent", "pending", true, false), ("resent", "approved", false, true),
        // Turned down, it can still be discarded.
        ("resent", "rejected", false, false),
        ("already_again", nil, false, false), ("may_have_run", nil, false, false), ("a_new_word", nil, false, false),
    ])
    func resend(word: String, next: String?, canResend: Bool, isSettled: Bool) {
        let copy = altered(became: "x", resend: word, next: next.map { ActivityAltered.Next(id: "b", state: $0) })
        #expect(copy.altered.canResend == canResend)
        #expect(copy.isSettled == isSettled)
        // One that may have gone out never says that nothing was sent.
        #expect(copy.outcome.contains("Nothing was sent.") == (word != "may_have_run"))
    }
}
