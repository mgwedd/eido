import XCTest

/// The copy on this iPhone, in pictures: its card, then reading, deciding and writing with the Mac away,
/// and what became of that once it is back.
@MainActor
final class CopyPictureTests: PictureWalk {
    func testLightAndDark() throws { try walk(.light) { try copy($0) } }
    func testLargeText() throws { try walk(.large) { try copy($0) } }

    private func copy(_ demo: DemoApp) throws {
        try demo.enter()
        try demo.openCopyCard()
        try keep("copy-card", demo)
        try demo.openCopy()
        try keepAll("copy", demo)

        try demo.tapCopy("Waits for you, Email", to: "an approval in the copy")
        try keepAll("copy-approval", demo)
        try demo.tapCopy("Approve", to: "the end of a decision in the copy")
        try demo.expectWords("Approved on this iPhone")
        try keep("copy-approved", demo)
        try demo.tapCopy("See what you wrote here", to: "the outbox")
        try demo.expectWords("nothing has happened yet")
        try keep("copy-outbox", demo)
        try demo.goBackInCopy(to: "the approval in the copy")
        try demo.goBackInCopy(to: "the first page of the copy")

        try demo.tapCopy("Email, ", to: "the emails of the copy")
        try keepAll("copy-email", demo)
        try demo.tapCopy("Thursday workshop", to: "a conversation")
        try keepAll("copy-conversation", demo)
        try demo.tapCopy("Reply", to: "an answer")
        try keep("copy-reply", demo)
        try demo.tapCopy("Cancel", to: "the conversation, after the answer")
        try demo.goBackInCopy(to: "the emails of the copy")
        try demo.goBackInCopy(to: "the first page of the copy")

        try demo.tapCopy("Texts, ", to: "the texts of the copy")
        try demo.tapCopy("Kai Mercer", to: "a day of texts")
        try keepAll("copy-texts", demo)
        try demo.goBackInCopy(to: "the texts of the copy")
        try demo.goBackInCopy(to: "the first page of the copy")
        for (area, name) in [("Calendar, ", "copy-calendar"), ("To-dos, ", "copy-todos"), ("Money, ", "copy-money")] {
            try demo.tapCopy(area, to: name)
            try keep(name, demo)
            try demo.goBackInCopy(to: "the first page of the copy")
        }

        try demo.type("cover", into: "Search the copy")
        try demo.expectWords("Winter cover")
        try keep("copy-search", demo)
        try demo.tapCopy("Clear the search", to: "the first page of the copy")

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
