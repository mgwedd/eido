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
        try auditCards(["Bills and dates", "What eido did", "Clean a text", "Connections"], alsoChat: true)
    }

    func testSettingsCards() throws {
        try auditCards(["Waiting for you", "Who gets what", "Look and alerts", "Set up eido", "Update eido", "Is eido healthy"])
    }

    /// The audit looks at every card that is still in the chat, so a long chat would run out of its time.
    private func auditCards(_ titles: [String], alsoChat: Bool = false) throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        if alsoChat { try audit("chat", demo) }
        for title in titles {
            try demo.open(title)
            try audit(title, demo)
        }
        try demo.open("Who gets what")
        try demo.openRule()
        try audit("a rule of who gets what", demo)
        try demo.stopRule()
        try audit("what stopping it does", demo)
        try demo.close()
        try demo.close()
        try demo.open("What eido did")
        try demo.openRun()
        try audit("a run of many changes", demo)
        try demo.close()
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

    func testCopy() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.openCopyCard()
        try audit("the card of the copy", demo)
        try demo.openCopy()
        try audit("the copy", demo)
        try demo.tapCopy("Waits for you, Email", to: "an approval in the copy")
        try audit("an approval in the copy", demo)
        try demo.goBackInCopy(to: "the first page of the copy")
        try demo.tapCopy("Email, ", to: "the emails of the copy")
        try audit("the emails of the copy", demo)
        try demo.tapCopy("Thursday workshop", to: "a conversation")
        try audit("a conversation in the copy", demo)
        try demo.tapCopy("Reply", to: "an answer")
        try audit("an answer in the copy", demo)
    }

    func testOutsideQuestion() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.send("When is the workshop?")
        try demo.expectOutsideQuestion()
        try audit("the question about the outside AI", demo)
        try demo.stayOnMac()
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
        do {
            try audit(screen, demo, for: .all)
        } catch let error as NSError where error.code == Self.ranOutOfTime {
            // On a slow Mac all checks at once can take longer than the audit gives itself.
            print("AUDIT once more, check by check: \(screen)")
            for kind in Self.slowKinds { try audit(screen, demo, for: kind) }
            try audit(screen, demo, for: .all.subtracting(XCUIAccessibilityAuditType(Self.slowKinds)))
        }
    }

    /// "Audit failed to complete in time".
    private static let ranOutOfTime = -56
    /// These draw the screen again at other text sizes, or measure its colours.
    private static let slowKinds: [XCUIAccessibilityAuditType] = [.dynamicType, .textClipped, .contrast]

    private func audit(_ screen: String, _ demo: DemoApp, for kinds: XCUIAccessibilityAuditType) throws {
        let visible = demo.visiblePage
        var hasFailed = false
        try demo.app.performAccessibilityAudit(for: kinds) { issue in
            let artefact = Self.artefact(issue, visible: visible)
            // Name the screen and the element, since the log is all there is to go by on CI.
            let verdict = artefact.map { "let by (\($0))" } ?? "failed"
            let element = issue.element.map { "\($0.label) \($0.frame)" } ?? "no element"
            print("AUDIT \(verdict) \(screen): \(issue.compactDescription) [\(element)]")
            if artefact == nil {
                hasFailed = true
                print("AUDIT detail: \(issue.detailedDescription.replacingOccurrences(of: "\n", with: " "))")
            }
            return artefact != nil
        }
        if hasFailed {
            let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            picture.name = "audit-\(screen.lowercased().split { !$0.isLetter }.joined(separator: "-").prefix(40))"
            picture.lifetime = .keepAlways
            add(picture)
        }
    }

    // MARK: - What the audit gets wrong

    /// Why a finding is none, or nil. Each entry is one kind of finding on one element, named or told by
    /// where it lies, with the proof. Fix the app before adding to this.
    private static func artefact(_ issue: XCUIAccessibilityAuditIssue, visible: CGRect) -> String? {
        guard let element = issue.element else { return nil }

        // The system draws a button in the navigation bar and stops its growth at the largest ordinary
        // size. A long press shows it large instead.
        if issue.auditType == .dynamicType, ["Skip", "Cancel"].contains(element.label), element.frame.maxY < visible.minY {
            return "a button in the navigation bar"
        }

        // In the largest sizes the chat's own bar has no room for this name, so its symbol stands alone. A
        // long press shows the name large, as in a navigation bar.
        if issue.auditType == .dynamicType, element.label == "Everything" { return "a button in the chat's bar" }

        // An amount or a web address by itself. VoiceOver reads both as they are meant.
        if issue.auditType == .sufficientElementDescription,
           element.label.wholeMatch(of: /\$[0-9,]+\.[0-9]{2}|[a-z0-9-]+(\.[a-z0-9-]+)+/) != nil {
            return "an amount or an address"
        }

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
        guard !visible.insetBy(dx: -1, dy: -1).contains(frame) else { return false }
        // What stands beside the page, in the header or the foot, lies outside it too, but can be tapped.
        return visible.intersects(frame) || !element.isHittable
    }
}
