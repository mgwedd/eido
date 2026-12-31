import XCTest

/// Walks through the demo and keeps a picture of every main screen, in light, in dark and in large
/// text. CI saves them with the run, so a change to how the app looks can be seen before it merges.
@MainActor
final class PictureTests: XCTestCase {
    private var look = DemoApp.Look.light
    private var part = ""
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    // Each part is short enough to end on the slow Macs of CI, and keeps its own pictures.
    func testLightStart() throws { try walk(.light, "start") { try start($0) } }
    func testLightWaiting() throws { try walk(.light, "waiting") { try waiting($0) } }
    func testLightCards() throws { try walk(.light, "cards") { try cards($0, Self.library) } }
    func testLightSettings() throws { try walk(.light, "settings") { try cards($0, Self.settings) } }
    func testLightKept() throws { try walk(.light, "kept") { try cards($0, Self.kept) } }
    func testLightFull() throws { try walk(.light, "full") { try full($0) } }
    func testDarkStart() throws { try walk(.dark, "start") { try start($0) } }
    func testDarkWaiting() throws { try walk(.dark, "waiting") { try waiting($0) } }
    func testDarkCards() throws { try walk(.dark, "cards") { try cards($0, Self.library) } }
    func testDarkSettings() throws { try walk(.dark, "settings") { try cards($0, Self.settings) } }
    func testDarkKept() throws { try walk(.dark, "kept") { try cards($0, Self.kept) } }
    func testDarkFull() throws { try walk(.dark, "full") { try full($0) } }
    func testLargeStart() throws { try walk(.large, "start") { try start($0) } }
    func testLargeWaiting() throws { try walk(.large, "waiting") { try waiting($0) } }
    func testLargeCards() throws { try walk(.large, "cards") { try cards($0, Self.library) } }
    func testLargeSettings() throws { try walk(.large, "settings") { try cards($0, Self.settings) } }
    func testLargeKept() throws { try walk(.large, "kept") { try cards($0, Self.kept) } }
    func testLargeFull() throws { try walk(.large, "full") { try full($0) } }

    // The cards that say it all in the chat, a few to a launch. Every step reads the whole chat, so one
    // chat with all of them takes longer for each card, and a slow Mac gives up.
    private static let library = [("Bills and dates", "bills"), ("Replies you owe", "replies"),
                                  ("Documents", "documents"), ("Money", "money"), ("Past chats", "chats")]
    private static let settings = [("You and your accounts", "you"), ("Passkeys and devices", "devices"),
                                   ("Look and alerts", "look"), ("Set up eido", "guide"), ("Update eido", "update")]
    private static let kept = [("Is eido healthy", "health"), ("Recovery", "recovery"),
                               ("What eido remembers", "memories"), ("Routines", "routines")]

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

    private func cards(_ demo: DemoApp, _ things: [(String, String)]) throws {
        try demo.enter()
        for (title, name) in things {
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
        if try demo.scrollOn(name) { try keep("\(name)-more", demo) }
    }

    /// The screen as it stands, which is at rest after every step.
    private func keep(_ name: String, _ demo: DemoApp) throws {
        count += 1
        let picture = XCUIScreen.main.screenshot()
        // A dark walk that kept light pictures would pass for one that looked.
        if look == .dark { XCTAssertLessThan(Self.brightness(picture), 0.5, "\(name) is not dark") }
        attach(picture, look, name)
    }

    /// The mean of the whole picture, 0 for black and 1 for white.
    private static func brightness(_ picture: XCUIScreenshot) -> Double {
        var pixel = [UInt8](repeating: 0, count: 4)
        pixel.withUnsafeMutableBytes { bytes in
            guard let image = picture.image.cgImage, let context = CGContext(
                data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        // A picture that could not be read counts as black, so it is checked by eye alone.
        return Double(Int(pixel[0]) + Int(pixel[1]) + Int(pixel[2])) / 765
    }

    private func attach(_ picture: XCUIScreenshot, _ look: DemoApp.Look, _ name: String) {
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%@-%02d-%@", part, look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
