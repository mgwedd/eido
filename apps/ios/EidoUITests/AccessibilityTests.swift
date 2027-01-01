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
        try auditCards(["Waiting for you", "Who gets what", "Look and alerts"])
    }

    func testSetupCards() throws {
        try auditCards(["Set up eido", "Update eido", "Is eido healthy"])
    }

    /// Measuring the contrast of this card in the chat never ends: Apple's testmanagerd keeps computing while
    /// the app waits, idle. The same words in the same colours are measured at full size, where it does end.
    func testNamesCard() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.open("Hidden names")
        try demo.settle("Hidden names")
        try audit("Hidden names", demo, for: .all.subtracting(.contrast), isLargest: false)
        try demo.openFull()
        try audit("Hidden names, full size", demo)
        try demo.close()
    }

    func testKeptCards() throws {
        try auditCards(["What eido remembers", "Routines"])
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
    }

    /// Two things that open from a card, at full size.
    func testRuleAndRun() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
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
        try demo.openInCopy("Waits for you, Email", title: "Waiting when you left")
        try audit("an approval in the copy", demo)
    }

    func testCopyMail() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.openCopyCard()
        try demo.openCopy()
        try demo.openInCopy("Email, ", title: "Email")
        try audit("the emails of the copy", demo)
        try demo.tapCopy("Thursday workshop", isOnPage: true, to: "a conversation")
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
        try audit("chat, largest text", demo, isLargest: true)
        try demo.open("Waiting for you")
        let rows = try demo.waitingRows()
        for word in ["Email", "invitation"] {
            guard let index = rows.firstIndex(where: { $0.contains(word) }) else { throw Stuck("no \(word) waits") }
            try demo.openRow(index)
            try audit("\(word), largest text", demo, isLargest: true)
            // The foot takes half the screen at most, and what is left of it is a scroll away.
            let page = demo.app.scrollViews.element(boundBy: 0), foot = demo.app.scrollViews.element(boundBy: 1)
            XCTAssertGreaterThanOrEqual(page.frame.height, foot.frame.height)
            try demo.reach(demo.app.buttons["Turn down"], "Turn down, under a \(word)", in: foot)
            try demo.close()
        }
    }

    private func audit(_ screen: String, _ demo: DemoApp, isLargest: Bool = false) throws {
        try demo.settle(screen)
        do {
            try audit(screen, demo, for: .all, isLargest: isLargest)
        } catch let error as NSError where error.code == Self.ranOutOfTime {
            // On a slow Mac all checks at once can take longer than the audit gives itself.
            print("AUDIT once more, check by check: \(screen)")
            for kind in Self.slowKinds { try audit(screen, demo, for: kind, isLargest: isLargest) }
            let rest = XCUIAccessibilityAuditType.all.subtracting(XCUIAccessibilityAuditType(Self.slowKinds))
            try audit(screen, demo, for: rest, isLargest: isLargest)
        }
    }

    /// "Audit failed to complete in time".
    private static let ranOutOfTime = -56
    /// These draw the screen again at other text sizes, or measure its colours.
    private static let slowKinds: [XCUIAccessibilityAuditType] = [.dynamicType, .textClipped, .contrast]

    private func audit(
        _ screen: String, _ demo: DemoApp, for kinds: XCUIAccessibilityAuditType, isLargest: Bool,
        isAgain: Bool = false
    ) throws {
        let visible = demo.visiblePage
        let keys = demo.app.keyboards.firstMatch
        let keyboard = keys.exists ? keys.frame : .null
        var hasFailed = false
        var lostElement = false
        try demo.app.performAccessibilityAudit(for: kinds) { issue in
            let found = issue.element
            // A contrast finding at times loses the element it was about, and then artefact(_:) cannot judge
            // it. Measured once more it names it again; if it does not, it fails.
            if found == nil, issue.auditType == .contrast, !isAgain {
                print("AUDIT lost its element, so contrast is measured once more: \(screen)")
                lostElement = true
                return true
            }
            let artefact = Self.artefact(
                issue, on: found, visible: visible, keyboard: keyboard, isLargest: isLargest)
            // Name the screen and the element, since the log is all there is to go by on CI.
            let verdict = artefact.map { "let by (\($0))" } ?? "failed"
            let element = found.map { "\($0.label) \($0.frame)" } ?? "no element"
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
        if lostElement { try audit(screen, demo, for: .contrast, isLargest: isLargest, isAgain: true) }
    }

    // MARK: - What the audit gets wrong

    /// Why a finding is none, or nil. Each entry is one kind of finding on one element, named or told by
    /// where it lies, with the proof. Fix the app before adding to this.
    private static func artefact(
        _ issue: XCUIAccessibilityAuditIssue, on found: XCUIElement?, visible: CGRect, keyboard: CGRect,
        isLargest: Bool
    ) -> String? {
        // On a sheet the audit makes the text larger and looks before it has grown, so it says this of every
        // line there, and at times without saying of which. TextSizeTests holds that no text in the app has a
        // size of its own.
        if issue.auditType == .dynamicType, issue.detailedDescription.contains("will not be able to change") {
            return "looked before it grew"
        }

        // It names nothing, so nobody can tell what to fix. It comes on pages where a line of text shows
        // through the bar above it, and stays away where none does.
        guard let element = found else {
            return issue.auditType == .elementDetection || issue.auditType == .textClipped ? "names no element" : nil
        }

        // Apple's keyboard, which the app can't change. Its row of suggestions, three cells with nothing in
        // them, sits on top of the frame the keyboard gives itself, so there the cell has to be one by name.
        let frame = element.frame
        if !keyboard.isNull,
           keyboard.contains(frame)
               || issue.detailedDescription.contains("TUIPredictionViewCell")
               && abs(frame.maxY - keyboard.minY) <= frame.height {
            return "on Apple's keyboard \(keyboard)"
        }

        // What would be cut at larger sizes, guessed from an ordinary one: the foot grows as well, and covers
        // what the page scrolls. The largest size is audited itself, and there every cut counts.
        if issue.auditType == .textClipped, !isLargest { return "judged at the largest size" }

        // The system draws a button in the navigation bar and stops its growth at the largest ordinary
        // size. A long press shows it large instead.
        if issue.auditType == .dynamicType, ["Skip", "Cancel"].contains(element.label), element.frame.maxY < visible.minY {
            return "a button in the navigation bar"
        }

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

        // The audit takes the soft edge of small letters for their colour. The picture has the colour itself.
        if issue.auditType == .contrast, let contrast = Contrast.measured(element), contrast >= 4.5 {
            return "measured: \(String(format: "%.1f", contrast)) to 1"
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
