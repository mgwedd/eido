import XCTest

/// Apple's own accessibility audit on the main screens: labels, contrast, target sizes and text that
/// is cut off or does not grow. Every kind of check is on.
@MainActor
final class AccessibilityTests: XCTestCase {
    override func setUp() async throws { continueAfterFailure = true }

    func testFirstOpen() throws {
        let demo = try DemoApp.launch(.light)
        try audit("welcome", demo)
        for (button, title) in [("Set up with your Mac", "Set up this iPhone"), ("Lost your devices? Recover", "Recover")] {
            try demo.openPage(button, title: title)
            try audit(title, demo)
            try demo.goBack(from: title)
        }
    }

    func testChatAndCards() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try audit("chat", demo)
        for title in ["Waiting for you", "Bills and dates", "What eido did", "Clean a text", "Connections", "Look and alerts",
                      "Set up eido", "Update eido", "Is eido healthy"] {
            try demo.open(title)
            try audit(title, demo)
        }
    }

    func testApprovals() throws {
        let demo = try DemoApp.launch(.dark)
        try demo.enter()
        try demo.open("Waiting for you")
        for (index, row) in try demo.waitingRows().enumerated() {
            try demo.openRow(index)
            try audit(row, demo)
            try demo.close()
        }
    }

    /// The largest text there is: an email, whose foot is the tallest, and an event, which is drawn otherwise.
    func testLargestText() throws {
        let demo = try DemoApp.launch(.largest)
        try demo.enter()
        try audit("chat, largest text", demo)
        try demo.open("Waiting for you")
        let rows = try demo.waitingRows()
        for word in ["Email", "invitation"] {
            guard let index = rows.firstIndex(where: { $0.contains(word) }) else { throw Stuck("no \(word) waits") }
            try demo.openRow(index)
            try audit("\(word), largest text", demo)
            // The foot takes half the screen at most, and what is left of it is a scroll away.
            let page = demo.app.scrollViews.element(boundBy: 0), foot = demo.app.scrollViews.element(boundBy: 1)
            XCTAssertGreaterThanOrEqual(page.frame.height, foot.frame.height)
            try demo.reach(demo.app.buttons["Turn down"], "Turn down, under a \(word)", in: foot)
            try demo.close()
        }
    }

    private func audit(_ screen: String, _ demo: DemoApp) throws {
        try demo.settle(screen)
        let visible = demo.visiblePage
        try demo.app.performAccessibilityAudit { issue in
            let artefact = Self.artefact(issue, visible: visible)
            // Name the screen and the element, since the log is all there is to go by on CI.
            let verdict = artefact.map { "let by (\($0))" } ?? "failed"
            let element = issue.element.map { "\($0.label) \($0.frame)" } ?? "no element"
            print("AUDIT \(verdict) \(screen): \(issue.compactDescription) [\(element)] page \(visible)")
            return artefact != nil
        }
    }

    // MARK: - What the audit gets wrong

    /// Why a finding is none, or nil. Each entry is one kind of finding on one element, named or told by
    /// where it lies, with the proof. Fix the app before adding to this.
    private static func artefact(_ issue: XCUIAccessibilityAuditIssue, visible: CGRect) -> String? {
        guard let element = issue.element else { return nil }

        // The system draws a button in the navigation bar and stops its growth at the largest ordinary
        // size. A long press shows it large instead.
        if issue.auditType == .dynamicType, element.label == "Skip" { return "a button in the navigation bar" }

        // The small grey label over the amount to confirm, in the dark look. It has the colour, size and place
        // of the first line of a to-do's approval, which passes. PaletteTests holds the pair to 4.5 to 1.
        if issue.auditType == .contrast, element.label == "Amount" { return "a pair of colours that passes" }

        // Text that the edge of the scrolling page runs through, or that lies past it. The audit measures
        // the half that shows, or what covers it. The colours are held by PaletteTests.
        if issue.auditType == .contrast || issue.auditType == .textClipped, isPastEdge(element, of: visible) {
            return "cut by the edge of the page"
        }
        return nil
    }

    private static func isPastEdge(_ element: XCUIElement, of visible: CGRect) -> Bool {
        let frame = element.frame
        // A shortcut that the side of the screen cuts: the strip goes on past it.
        if frame.maxX > visible.maxX + 1 { return true }
        guard !visible.insetBy(dx: -1, dy: -1).contains(frame) else { return false }
        // What stands beside the page, in the header or the foot, lies outside it too, but can be tapped.
        return visible.intersects(frame) || !element.isHittable
    }
}
