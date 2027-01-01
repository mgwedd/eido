import Foundation
import Testing

@testable import Eido

struct AddressTextTests {
    /// Each place to break, drawn as a bar.
    private func breaks(_ text: String, anywhere: Bool = false) -> String {
        AddressBreaks.adding(to: text, anywhere: anywhere).replacingOccurrences(of: "\u{200B}", with: "|")
    }

    @Test("an address breaks after its parts, and other words as ever", arguments: [
        ("Email to office@harbormarina.example.com", "Email to office@|harbormarina.|example.|com"),
        ("news.example.org", "news.|example.|org"),
        ("The rent is late. Pay $412.80.", "The rent is late. Pay $412.80."),
        ("", ""), ("two  spaces", "two  spaces"),
    ])
    func parts(text: String, shown: String) {
        #expect(breaks(text) == shown)
    }

    @Test("in the largest sizes it breaks anywhere, so no hyphen is written into it")
    func anywhere() {
        #expect(breaks("To a@b.co", anywhere: true) == "To a|@|b|.|c|o|")
    }

    @Test("what has to fit on a line for an address to break only after its parts")
    func widest() {
        #expect(AddressBreaks.parts(of: "Email to office@harbormarina.example.com")
            == ["office@", "harbormarina.", "example.", "com"])
        #expect(AddressBreaks.parts(of: "Waiting for Ada\na@b.co") == ["a@", "b.", "co"])
        #expect(AddressBreaks.parts(of: "The rent is late. Pay $412.80.") == [])
    }

    @Test("nothing but the places to break is added", arguments: [true, false])
    func nothingElse(anywhere: Bool) {
        let text = "Reply to kai+boat@example.invalid, about 412.80 now"
        #expect(AddressBreaks.adding(to: text, anywhere: anywhere).replacingOccurrences(of: "\u{200B}", with: "") == text)
    }
}
