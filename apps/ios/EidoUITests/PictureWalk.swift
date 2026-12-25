import XCTest

/// A walk through the demo that keeps a picture of each screen it comes to.
@MainActor
class PictureWalk: XCTestCase {
    private var look = DemoApp.Look.light
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    final func walk(_ look: DemoApp.Look, _ steps: @MainActor (DemoApp) throws -> Void) throws {
        self.look = look
        let demo = try DemoApp.launch(look)
        do {
            try steps(demo)
        } catch {
            // Where it got stuck.
            print(demo.describe())
            attach(XCUIScreen.main.screenshot(), look, "stuck")
            throw error
        }
    }

    /// The screen, and once more after scrolling when there is more of it.
    final func keepAll(_ name: String, _ demo: DemoApp) throws {
        try keep(name, demo)
        let page = name.hasPrefix("copy") ? demo.copyPage : nil
        if try demo.scrollOn(name, in: page) { try keep("\(name)-more", demo) }
    }

    /// The screen as it stands, which is at rest after every step. The light walk keeps it in dark too.
    final func keep(_ name: String, _ demo: DemoApp) throws {
        count += 1
        attach(XCUIScreen.main.screenshot(), look, name)
        guard look == .light else { return }
        XCUIDevice.shared.appearance = .dark
        try demo.settle("\(name), in dark")
        attach(XCUIScreen.main.screenshot(), .dark, name)
        XCUIDevice.shared.appearance = .light
        try demo.settle("\(name), in light again")
    }

    private func attach(_ picture: XCUIScreenshot, _ look: DemoApp.Look, _ name: String) {
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%02d-%@", look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
