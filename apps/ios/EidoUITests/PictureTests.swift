import XCTest

/// Walks through the demo and keeps a picture of every main screen, in light, in dark and in large
/// text. CI saves them with the run, so a change to how the app looks can be seen before it merges.
@MainActor
final class PictureTests: XCTestCase {
    private var look = DemoApp.Look.light
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    func testLight() { walk(.light) }
    func testDark() { walk(.dark) }
    func testLargeText() { walk(.large) }

    private func walk(_ look: DemoApp.Look) {
        self.look = look
        let demo = DemoApp.launch(look)
        XCTAssertTrue(demo.app.buttons["Try the demo"].waitForExistence(timeout: 20))
        keepAll("welcome", demo)
        demo.app.swipeDown()
        demo.openPage("Set up with your Mac", title: "Set up this iPhone")
        keepAll("setup", demo)
        demo.goBack(from: "Set up this iPhone")
        demo.openPage("Lost your devices? Recover", title: "Recover")
        keepAll("recover", demo)
        demo.goBack(from: "Recover")
        demo.enter()
        keep("chat")
        demo.openFull()
        keepAll("day", demo)
        demo.close()

        demo.open("Waiting for you")
        keep("waiting")
        for (index, row) in demo.waitingRows.enumerated() {
            demo.tapRow(row)
            keepAll("approval-\(index + 1)", demo)
            demo.close()
        }
        if demo.app.buttons["Approve several"].firstMatch.exists {
            demo.app.buttons["Approve several"].firstMatch.tap()
            demo.settle()
            keepAll("approve-several", demo)
            demo.close()
        }
        keepDecision(demo)

        for (title, name) in [("Bills and dates", "bills"), ("Replies you owe", "replies"), ("Documents", "documents"),
                              ("Money", "money"), ("Past chats", "chats"), ("You and your accounts", "you"),
                              ("Passkeys and devices", "devices"), ("Look and alerts", "look"),
                              ("Set up eido", "guide"), ("Update eido", "update"), ("Is eido healthy", "health"),
                              ("Recovery", "recovery")] {
            demo.open(title)
            keep(name)
        }
        for (title, name) in [("What eido did", "did"), ("Clean a text", "clean"), ("Connections", "connections")] {
            demo.open(title)
            keep(name)
            demo.openFull()
            keepAll("\(name)-full", demo)
            demo.close()
        }

        demo.app.buttons["Everything"].firstMatch.tap()
        demo.settle()
        keep("everything")
        demo.close()

        demo.ask("When is the workshop?")
        keep("answer")
    }

    /// Approves the email that waits, and keeps how that ends. Six wait in the demo.
    private func keepDecision(_ demo: DemoApp) {
        demo.open("Waiting for you")
        guard let row = demo.waitingRows.first(where: { $0.localizedCaseInsensitiveContains("email") }) else {
            return XCTFail("No email waits")
        }
        demo.tapRow(row)
        // The chat behind it has a Send of its own, out of reach.
        guard let send = demo.app.buttons.matching(identifier: "Send").allElementsBoundByIndex.last(where: { $0.isHittable })
        else { return XCTFail("The email can't be approved") }
        send.tap()
        XCTAssertTrue(demo.app.buttons["Next, 5 left"].waitForExistence(timeout: 10), "What is left is not said")
        demo.settle()
        keep("decided")
        demo.close()
    }

    /// The screen, and once more after scrolling when there is more of it.
    private func keepAll(_ name: String, _ demo: DemoApp) {
        let top = keep(name)
        demo.app.swipeUp()
        demo.settle()
        let below = XCUIScreen.main.screenshot()
        if below.pngRepresentation != top.pngRepresentation { attach(below, "\(name)-more") }
    }

    @discardableResult
    private func keep(_ name: String) -> XCUIScreenshot {
        let picture = XCUIScreen.main.screenshot()
        attach(picture, name)
        return picture
    }

    private func attach(_ picture: XCUIScreenshot, _ name: String) {
        count += 1
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%02d-%@", look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
