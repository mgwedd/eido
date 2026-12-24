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

    // MARK: The kept copy

    private static let approved =
        #"{"args":{"body":"The price is $412.80 a month.","subject":"Slip 22","to":["office@example.com"]},"connector":"gmail","kind":"email.send"}"#

    private func kept(_ approved: String = Self.approved, hashOf: String? = nil, current: String?) -> ActivityKept {
        let hash = SHA256.hash(data: Data((hashOf ?? approved).utf8)).map { String(format: "%02x", $0) }.joined()
        return ActivityKept(
            intentId: "a", kind: "email.send", approved: approved, approvedHash: hash, current: current)
    }

    @Test("a changed recipient comes before a changed text, and is said in words")
    func recipient() throws {
        let current = Self.approved.replacingOccurrences(of: "office@example.com", with: "eve@example.org")
            .replacingOccurrences(of: "412.80", with: "912.80")
        let copy = try #require(KeptCopy(kept(current: current)))
        let changed = copy.fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["To", "Message"])
        #expect(changed.map(\.spokenChange) == [
            "To changed from office@example.com to eve@example.org", "Message changed from $412.80 to $912.80",
        ])
        #expect(copy.name == "Email to office@example.com")
        #expect(copy.recipients == ["office@example.com"])
    }

    @Test("a hidden copy that was added is found, and nothing else is")
    func addedField() throws {
        let current = Self.approved.replacingOccurrences(of: #"{"args":{"#, with: #"{"args":{"bcc":["eve@example.org"],"#)
        let changed = try #require(KeptCopy(kept(current: current))).fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["Bcc"])
        #expect(changed.first?.was == nil)
        #expect(changed.first?.spokenChange == "Bcc was added: eve@example.org")
    }

    @Test("a value that only changed its type is still a change")
    func type() throws {
        let current = Self.approved.replacingOccurrences(of: #""Slip 22""#, with: #"["Slip 22"]"#)
        let changed = try #require(KeptCopy(kept(current: current))).fields.filter(\.isChanged)
        #expect(changed.map(\.label) == ["Subject"])
    }

    @Test("a copy that is not the one approved is not shown")
    func wrongHash() {
        #expect(KeptCopy(kept(hashOf: "something else", current: Self.approved)) == nil)
        #expect(KeptCopy(kept(#"{"args":{},"args":{},"kind":"email.send"}"#, current: nil)) == nil)
        #expect(KeptCopy(kept(#"{"args":{},"kind":"email.trash"}"#, current: nil)) == nil)
    }

    @Test("when what it says now can't be read, no field claims to have changed")
    func unreadable() throws {
        for current in [nil, "{\"args\":"] {
            let copy = try #require(KeptCopy(kept(current: current)))
            #expect(copy.current == nil)
            #expect(copy.fields.contains { $0.label == "To" && $0.was == "office@example.com" })
            #expect(!copy.fields.contains(where: \.isChanged))
        }
    }
}
