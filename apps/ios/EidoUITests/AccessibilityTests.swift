import XCTest

/// Apple's own accessibility audit on the main screens: labels, contrast, target sizes and text that
/// is cut off at large sizes.
@MainActor
final class AccessibilityTests: XCTestCase {
    override func setUp() async throws { continueAfterFailure = true }

    func testFirstOpen() throws {
        let demo = DemoApp.launch(.light)
        XCTAssertTrue(demo.app.buttons["Try the demo"].waitForExistence(timeout: 20))
        try audit("welcome", demo)
        for (button, title) in [("Set up with your Mac", "Set up this iPhone"), ("Lost your devices? Recover", "Recover")] {
            demo.openPage(button, title: title)
            try audit(title, demo)
            demo.goBack(from: title)
        }
    }

    func testChatAndCards() throws {
        let demo = DemoApp.launch(.light)
        demo.enter()
        try audit("chat", demo)
        for title in ["Waiting for you", "Bills and dates", "What eido did", "Clean a text", "Connections", "Look and alerts",
                      "Set up eido", "Update eido", "Is eido healthy"] {
            demo.open(title)
            try audit(title, demo)
        }
    }

    func testApprovals() throws {
        let demo = DemoApp.launch(.dark)
        demo.enter()
        demo.open("Waiting for you")
        for row in demo.waitingRows {
            demo.tapRow(row)
            try audit(row, demo)
            demo.close()
        }
    }

    private func audit(_ screen: String, _ demo: DemoApp) throws {
        try demo.app.performAccessibilityAudit { issue in
            // Name the screen and the element, since the log is all there is to go by on CI.
            print("AUDIT \(screen): \(issue.compactDescription) [\(issue.element?.label ?? "no element")]")
            return false
        }
    }
}
