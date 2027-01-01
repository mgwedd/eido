import XCTest

/// The copy on this iPhone, in pictures: its card, then reading, deciding and writing with the Mac away,
/// and what became of that once it is back.
@MainActor
final class CopyPictureTests: PictureWalk {
    // A few screens to a launch, each short enough to end on the slow Macs of CI.
    func testLightReading() throws { try walk(.light, "copy-reading") { try reading($0) } }
    func testLightMail() throws { try walk(.light, "copy-mail") { try mail($0) } }
    func testLightDeciding() throws { try walk(.light, "copy-deciding") { try deciding($0) } }
    func testDarkReading() throws { try walk(.dark, "copy-reading") { try reading($0) } }
    func testDarkMail() throws { try walk(.dark, "copy-mail") { try mail($0) } }
    func testDarkDeciding() throws { try walk(.dark, "copy-deciding") { try deciding($0) } }
    func testLargeReading() throws { try walk(.large, "copy-reading") { try reading($0) } }
    func testLargeMail() throws { try walk(.large, "copy-mail") { try mail($0) } }
    func testLargeDeciding() throws { try walk(.large, "copy-deciding") { try deciding($0) } }

    private func open(_ demo: DemoApp) throws {
        try demo.enter()
        try demo.openCopyCard()
        try keep("copy-card", demo)
        try demo.openCopy()
    }

    /// The first page of the copy, what it holds by part of life, and the search.
    private func reading(_ demo: DemoApp) throws {
        try open(demo)
        try keepAll("copy", demo)
        for (area, name) in [("Calendar", "copy-calendar"), ("To-dos", "copy-todos"), ("Money", "copy-money")] {
            try demo.openInCopy("\(area), ", title: area)
            try keep(name, demo)
            try demo.goBackInCopy()
        }

        try demo.type("cover", into: "Search the copy")
        try demo.expectWords("Winter cover")
        try keep("copy-search", demo)
    }

    /// Emails, a conversation, an answer to it, and texts.
    private func mail(_ demo: DemoApp) throws {
        try open(demo)
        try demo.openInCopy("Email, ", title: "Email")
        try keepAll("copy-email", demo)
        try demo.tapCopy("Thursday workshop", isOnPage: true, to: "a conversation")
        try keepAll("copy-conversation", demo)
        try demo.tapCopy("Reply", to: "an answer")
        try keep("copy-reply", demo)
        try demo.tapCopy("Cancel", to: "the conversation, after the answer")
        try demo.goBackInCopy(to: "Email")
        try demo.goBackInCopy()

        try demo.openInCopy("Texts, ", title: "Texts")
        try demo.tapCopy("Kai Mercer", isOnPage: true, to: "a day of texts")
        try keepAll("copy-texts", demo)
    }

    /// A decision and a to-do made with the Mac away, and what became of them once it is back.
    private func deciding(_ demo: DemoApp) throws {
        try open(demo)
        try demo.openInCopy("Waits for you, Email", title: "Waiting when you left")
        try keepAll("copy-approval", demo)
        try demo.tapCopy("Approve", to: "the end of a decision in the copy")
        try demo.expectWords("Approved on this iPhone")
        try keep("copy-approved", demo)
        try demo.openInCopy("See what you wrote here", isOnPage: false, title: "What you wrote here")
        try demo.expectWords("nothing has happened yet")
        try keep("copy-outbox", demo)
        try demo.goBackInCopy(to: "Waiting when you left")
        try demo.goBackInCopy()

        try demo.tapCopy("New to-do", to: "a new to-do")
        try demo.type("Buy filters", into: "Title")
        try keep("copy-todo", demo)
        try demo.tapCopy("Keep it for your Mac", to: "the first page of the copy")
        try demo.expectWords("2 things to send")

        try demo.bringMacBack()
        try demo.openCopyCard()
        try demo.tapCopy("2 things, answered", to: "what became of it")
        try demo.expectWords("To-do: Buy filters")
        try keep("copy-answered", demo)
    }
}
