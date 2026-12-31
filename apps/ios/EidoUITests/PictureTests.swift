import XCTest

/// Walks through the demo and keeps a picture of every main screen, in light, in dark and in large
/// text. CI saves them with the run, so a change to how the app looks can be seen before it merges.
@MainActor
final class PictureTests: XCTestCase {
    private var look = DemoApp.Look.light
    private var part = ""
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    // Each part is short enough to end on the slow Macs of CI, and keeps its own pictures. The light walk
    // keeps the dark look too: turning the look over takes seconds, and a walk takes many minutes.
    func testLightStart() throws { try walk(.light, "start") { try start($0) } }
    func testLightWaiting() throws { try walk(.light, "waiting") { try waiting($0) } }
    func testLightCards() throws { try walk(.light, "cards") { try cards($0) } }
    func testLightFull() throws { try walk(.light, "full") { try full($0) } }
    func testLargeStart() throws { try walk(.large, "start") { try start($0) } }
    func testLargeWaiting() throws { try walk(.large, "waiting") { try waiting($0) } }
    func testLargeCards() throws { try walk(.large, "cards") { try cards($0) } }
    func testLargeFull() throws { try walk(.large, "full") { try full($0) } }

    private func walk(_ look: DemoApp.Look, _ part: String, _ screens: (DemoApp) throws -> Void) throws {
        self.look = look
        self.part = part
        do {
            try screens(DemoApp.launch(look))
        } catch {
            // Where it got stuck.
            attach(XCUIScreen.main.screenshot(), look, "stuck")
            throw error
        }
    }

    /// The first screens, the day, and a first question.
    private func start(_ demo: DemoApp) throws {
        try keepAll("welcome", demo)
        try demo.openPage("Set up with your Mac", title: "Set up this iPhone")
        try keepAll("setup", demo)
        try demo.goBack(from: "Set up this iPhone")
        try demo.openPage("Lost your devices? Recover", title: "Recover")
        try keepAll("recover", demo)
        try demo.goBack(from: "Recover")
        try demo.enter()
        XCTAssertTrue(demo.app.buttons["Open full size"].firstMatch.isHittable, "The day does not open at its top")
        try keep("chat", demo)
        try demo.openFull()
        try keepAll("day", demo)
        try demo.close()

        demo.app.buttons["Everything"].firstMatch.tap()
        try demo.settle("the Everything list")
        try keep("everything", demo)
        try demo.close()

        try demo.send("When is the workshop?")
        try demo.expectOutsideQuestion()
        try keepAll("outside", demo)
        try demo.stayOnMac()
        try keep("answer", demo)
    }

    /// Everything that waits, one by one, several at once, and what a decision looks like.
    private func waiting(_ demo: DemoApp) throws {
        try demo.enter()
        try demo.open("Waiting for you")
        try keep("list", demo)
        for index in try demo.waitingRows().indices {
            try demo.openRow(index)
            try keepAll("approval-\(index + 1)", demo)
            try demo.close()
        }
        let several = demo.app.buttons["Approve several"].firstMatch
        try demo.reach(several, "Approve several", in: demo.app.scrollViews.firstMatch)
        several.tap()
        try demo.expectMark("approving several")
        try demo.settle("Approve several")
        try keepAll("several", demo)
        try demo.close()

        try demo.open("Waiting for you")
        try demo.decide()
        try keep("decided", demo)
        try demo.close()
    }

    /// The cards that say it all in the chat.
    private func cards(_ demo: DemoApp) throws {
        try demo.enter()
        for (title, name) in [("Bills and dates", "bills"), ("Replies you owe", "replies"), ("Documents", "documents"),
                              ("Money", "money"), ("Past chats", "chats"), ("You and your accounts", "you"),
                              ("Passkeys and devices", "devices"), ("Look and alerts", "look"),
                              ("Set up eido", "guide"), ("Update eido", "update"), ("Is eido healthy", "health"),
                              ("Recovery", "recovery")] {
            try demo.open(title)
            try keep(name, demo)
        }
    }

    /// The cards that open at full size, and what opens from them.
    private func full(_ demo: DemoApp) throws {
        try demo.enter()
        for (title, name) in [("What eido did", "did"), ("Who gets what", "access"), ("Clean a text", "clean"),
                              ("Connections", "connections"), ("Hidden names", "names")] {
            try demo.open(title)
            try keep(name, demo)
            try demo.openFull()
            try keepAll("\(name)-full", demo)
            try demo.close()
        }

        try demo.open("Who gets what")
        try demo.openRule()
        try keepAll("rule", demo)
        try demo.stopRule()
        try keepAll("change", demo)
        try demo.close()
        try demo.close()

        try demo.open("What eido did")
        try demo.openRun()
        try keepAll("run", demo)
        try demo.close()
    }

    /// The screen, and once more after scrolling when there is more of it.
    private func keepAll(_ name: String, _ demo: DemoApp) throws {
        try keep(name, demo)
        if try demo.scrollOn(name) { try keep("\(name)-more", demo, inBothLooks: false) }
    }

    /// The screen as it stands, which is at rest after every step. The light walk keeps it in dark too.
    private func keep(_ name: String, _ demo: DemoApp, inBothLooks: Bool = true) throws {
        count += 1
        attach(XCUIScreen.main.screenshot(), look, name)
        guard look == .light, inBothLooks else { return }
        XCUIDevice.shared.appearance = .dark
        try demo.settle("\(name), in dark")
        attach(XCUIScreen.main.screenshot(), .dark, name)
        XCUIDevice.shared.appearance = .light
        try demo.settle("\(name), in light again")
    }

    private func attach(_ picture: XCUIScreenshot, _ look: DemoApp.Look, _ name: String) {
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%@-%02d-%@", part, look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
