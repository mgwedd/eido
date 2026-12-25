import XCTest

/// Walks through the demo and keeps a picture of every main screen, in light, in dark and in large
/// text. CI saves them with the run, so a change to how the app looks can be seen before it merges.
@MainActor
final class PictureTests: XCTestCase {
    private var look = DemoApp.Look.light
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    func testLight() throws { try walk(.light) }
    func testDark() throws { try walk(.dark) }
    func testLargeText() throws { try walk(.large) }

    private func walk(_ look: DemoApp.Look) throws {
        self.look = look
        let demo = try DemoApp.launch(look)
        keep("setup")
        try demo.enter()
        keep("chat")
        try demo.openFull()
        try keepAll("day", demo)
        try demo.close()

        try demo.open("Waiting for you")
        keep("waiting")
        for index in try demo.waitingRows().indices {
            try demo.openRow(index)
            try keepAll("approval-\(index + 1)", demo)
            try demo.close()
        }
        let several = demo.app.buttons["Approve several"].firstMatch
        try demo.reach(several, "Approve several", in: demo.app.scrollViews.firstMatch)
        several.tap()
        try keepAll("approve-several", demo)
        try demo.close()

        for (title, name) in [("Bills and dates", "bills"), ("Replies you owe", "replies"), ("Documents", "documents"),
                              ("Money", "money"), ("Past chats", "chats"), ("You and your accounts", "you"),
                              ("Passkeys and devices", "devices"), ("Look and alerts", "look"),
                              ("Set up eido", "guide"), ("Update eido", "update"), ("Is eido healthy", "health"),
                              ("Recovery", "recovery")] {
            try demo.open(title)
            keep(name)
        }
        for (title, name) in [("What eido did", "did"), ("Clean a text", "clean"), ("Connections", "connections")] {
            try demo.open(title)
            keep(name)
            try demo.openFull()
            try keepAll("\(name)-full", demo)
            try demo.close()
        }

        try demo.open("What eido did")
        try demo.openRun()
        try keepAll("run", demo)
        try demo.close()

        demo.app.buttons["Everything"].firstMatch.tap()
        try demo.settle("the Everything list")
        keep("everything")
        try demo.close()

        try demo.ask("When is the workshop?")
        keep("answer")
    }

    /// The screen, and once more after scrolling when there is more of it.
    private func keepAll(_ name: String, _ demo: DemoApp) throws {
        let top = try demo.settle(name)
        keep(name)
        if try demo.scrollOn(from: top, name) { keep("\(name)-more") }
    }

    private func keep(_ name: String) { attach(XCUIScreen.main.screenshot(), name) }

    private func attach(_ picture: XCUIScreenshot, _ name: String) {
        count += 1
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%02d-%@", look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
