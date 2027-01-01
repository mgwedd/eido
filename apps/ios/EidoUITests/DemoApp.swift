import XCTest

/// A step that did not come about. It ends the test there, since every later step would only wait in vain.
struct Stuck: LocalizedError, CustomStringConvertible {
    let step: String

    init(_ step: String) { self.step = step }

    var description: String { "Stuck: \(step)" }
    var errorDescription: String? { description }
}

/// The app on a simulated iPhone, opened into its demo, so every test sees the same made-up data.
///
/// Nothing here waits for a set time. A step waits for what it needs, and fails with its name when that
/// does not come.
@MainActor
struct DemoApp {
    enum Look: String { case light, dark, large, largest }

    /// Long enough for the slow Macs that CI runs on.
    private static let patience: TimeInterval = 60

    let app: XCUIApplication

    /// Starts the app at its first screen.
    static func launch(_ look: Look) throws -> DemoApp {
        XCUIDevice.shared.appearance = look == .dark ? .dark : .light
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        switch look {
        case .light: break
        case .dark:
            // The simulator's own dark setting did not reach the app on CI, so the app is told its own
            // choice, the one "Look and alerts" sets.
            app.launchArguments += ["-appearance", "dark"]
        case .large:
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        case .largest:
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launch()
        let demo = DemoApp(app: app)
        try demo.expect(app.buttons["Try the demo"], "the first screen")
        return demo
    }

    /// Taps a button of the first screen. In large text it can be further down.
    private func tapFirst(_ title: String) throws {
        let button = app.buttons[title]
        try reach(button, "\(title), on the first screen", in: app.scrollViews.firstMatch)
        button.tap()
    }

    /// Opens a page from the first screen, and waits for its title.
    func openPage(_ button: String, title: String) throws {
        try tapFirst(button)
        try expect(app.navigationBars[title], title)
        try settle(title)
    }

    /// Back to the first screen from the page with this title.
    func goBack(from title: String) throws {
        app.navigationBars[title].buttons.firstMatch.tap()
        try expect(app.buttons["Try the demo"], "the first screen, after \(title)")
        try settle("the first screen")
    }

    /// Opens the demo from the first screen. The day is the first card in the chat.
    func enter() throws {
        try tapFirst("Try the demo")
        try expect(app.buttons["Open full size"].firstMatch, "the day, in the demo's chat")
        try settle("the day")
    }

    /// Opens a thing from the Everything list. Its card lands in the chat.
    func open(_ title: String) throws {
        app.buttons["Everything"].firstMatch.tap()
        let list = app.collectionViews.firstMatch
        try expect(list, "the Everything list")
        let row = list.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        try reach(row, "\(title), in Everything", in: list)
        row.tap()
        // The list slides away over the card, and two pictures taken before it moves look alike.
        guard app.searchFields["Find anything in eido"].waitForNonExistence(timeout: Self.patience) else {
            throw Stuck("the Everything list did not go away after \(title)")
        }
        try settle(title)
    }

    /// Opens the card at the end of the chat at full size. Its top, where the button is, can lie above the
    /// screen.
    func openFull() throws {
        let buttons = app.buttons.matching(identifier: "Open full size")
        let count = buttons.count
        guard count > 0 else { throw Stuck("the last card has no way to full size") }
        let button = buttons.element(boundBy: count - 1)
        try reach(button, "Open full size, on the last card", in: app.scrollViews.firstMatch)
        button.tap()
        try expect(app.buttons["Close"], "the card at full size")
        try settle("the card at full size")
    }

    /// Opens the run of many changes from "What eido did", the last card in the chat, at full size.
    func openRun() throws {
        let page = app.scrollViews.firstMatch
        let fold = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'eido did ' AND label ENDSWITH ' on its own'")).firstMatch
        try reach(fold, "what eido did on its own", in: page)
        fold.tap()
        try settle("what eido did on its own")
        let run = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Claude made '")).firstMatch
        try reach(run, "the run of many changes", in: page)
        run.tap()
        try expect(app.buttons["Close"], "the run at full size")
        try settle("the run at full size")
    }

    /// Opens Claude's rule from "Who gets what", the last card in the chat, at full size.
    func openRule() throws {
        let row = app.buttons.matching(NSPredicate(format: "label == 'Claude, outside your Mac'")).firstMatch
        try reach(row, "Claude, in Who gets what", in: app.scrollViews.firstMatch)
        row.tap()
        try expect(app.buttons["Close"], "Claude's rule at full size")
        try settle("Claude's rule at full size")
    }

    /// Asks to close the open rule, which first shows what that does.
    func stopRule() throws {
        let stop = app.buttons["Stop all email for Claude"].firstMatch
        try reach(stop, "Stop all email for Claude", in: app.scrollViews.firstMatch)
        stop.tap()
        try expect(app.buttons["Save"], "what stopping it does")
        try settle("what stopping it does")
    }

    /// Closes what is on top. What lies behind it has a Close of its own.
    func close() throws {
        try expect(app.buttons["Close"].firstMatch, "Close")
        guard let button = app.buttons.matching(identifier: "Close").allElementsBoundByIndex.last(where: \.isHittable)
        else { throw Stuck("no Close can be tapped") }
        button.tap()
        try settle("the chat, after Close")
    }

    // MARK: - What waits

    private var rows: XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Waits for you, '"))
    }

    /// The rows of what waits, as VoiceOver names them.
    func waitingRows() throws -> [String] {
        try scene().buttons.map(\.label).filter { $0.hasPrefix("Waits for you, ") }
    }

    /// Opens a row by its place, because its words say how long it has waited and so change.
    func openRow(_ index: Int) throws {
        let row = rows.element(boundBy: index)
        try reach(row, "row \(index + 1) of what waits", in: app.scrollViews.firstMatch)
        row.tap()
        try expect(app.buttons["Close"], "the approval in row \(index + 1)")
        try expectMark("the approval in row \(index + 1)")
        // Approving stays off for a moment after it opens, and a button that is off is drawn faint.
        try settle("the buttons of the approval in row \(index + 1)") { scene in
            scene.buttons.allSatisfy(\.isEnabled)
        }
    }

    /// What opens over the chat at full size says that it is the demo.
    func expectMark(_ screen: String) throws { try expect(app.staticTexts["Demo"], "the demo mark on \(screen)") }

    /// Approves the email that waits, and leaves the screen as that ends.
    func decide() throws {
        guard let index = try waitingRows().firstIndex(where: { $0.localizedCaseInsensitiveContains("email") }) else {
            throw Stuck("no email waits")
        }
        try openRow(index)
        // The foot scrolls by itself in large text. The chat behind it has a Send of its own.
        let foot = app.scrollViews.containing(.button, identifier: "Turn down").firstMatch
        let send = foot.buttons["Send"].firstMatch
        try reach(send, "Send, under the email", in: foot)
        send.tap()
        let next = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Next, '")).firstMatch
        try expect(next, "what is left after a decision")
        try settle("the end of a decision")
    }

    /// Types a question and sends it. The first one waits on a screen that asks about the outside AI.
    func send(_ question: String) throws {
        // A text field that grows is a text view to the system.
        let field = app.textFields["Message eido"].exists ? app.textFields["Message eido"] : app.textViews["Message eido"]
        field.tap()
        field.typeText(question)
        app.buttons["Send"].firstMatch.tap()
    }

    /// The screen that asks whether the outside AI may help, over the first question in the demo.
    func expectOutsideQuestion() throws {
        try expect(app.buttons["Yes, ask Anthropic"], "the question about the outside AI")
        try expectMark("the question about the outside AI")
        try settle("the question about the outside AI")
    }

    /// Says no to the outside AI, and waits for the first answer to be written out.
    func stayOnMac() throws {
        let no = app.buttons["No, stay on my Mac"]
        try reach(no, "No, under the question about the outside AI", in: app.scrollViews.firstMatch)
        no.tap()
        // The button says Stop for as long as the answer is on its way.
        try settle("the answer") { scene in scene.buttons.contains { $0.label == "Send" } }
    }

    // MARK: - The copy

    /// Opens the copy's card in the chat, which has it in use from the start.
    func openCopyCard() throws {
        try open("Copy on this iPhone")
        try expect(app.buttons["Look through the copy"].firstMatch, "the copy, in use")
        try settle("the card of the copy")
    }

    /// Opens the copy with the demo's Mac away. It stands over the chat, which stays there under it.
    func openCopy() throws {
        try reach(app.buttons["See it with your Mac away"].firstMatch, "the way into the copy", in: app.scrollViews.firstMatch)
        try tapCopy("See it with your Mac away", to: "the copy")
        try expect(age, "how old the copy is")
        try expectMark("the copy")
        try settle("the first page of the copy")
    }

    /// "As of 7:31 this morning", on every page of the copy.
    /// It is how a page of the copy is told from the chat, whose card of the copy says an age of its own.
    var age: XCUIElement { app.staticTexts.matching(identifier: "copy-age").firstMatch }

    /// What scrolls on top. The chat under the copy scrolls too, and can't be tapped.
    var copyPage: XCUIElement {
        app.scrollViews.allElementsBoundByIndex.first(where: \.isHittable) ?? app.scrollViews.firstMatch
    }

    /// Taps the button on top whose label starts like this. One on the page is first scrolled to where
    /// nothing covers it: a row under a bar counts as one that can be tapped, and the bar gets the tap.
    func tapCopy(_ label: String, isOnPage: Bool = false, to step: String) throws {
        let named = NSPredicate(format: "label BEGINSWITH %@", label)
        let found = app.buttons.matching(named)
        for isBack in [false, true] {
            for _ in 0..<14 {
                let page = visiblePage
                if let button = found.allElementsBoundByIndex.last(where: { button in
                    button.isHittable && (!isOnPage || (page.minY..<page.maxY).contains(button.frame.midY))
                }) {
                    button.tap()
                    try settle(step)
                    return
                }
                scrollCopy(to: named, back: isBack)
            }
        }
        throw Stuck("\(label), on the way to \(step), is not on the screen")
    }

    /// Scrolls the page on top, or the foot when that has the button: in large text it scrolls by itself.
    private func scrollCopy(to named: NSPredicate, back: Bool) {
        let foot = app.scrollViews.allElementsBoundByIndex.last { $0.isHittable && $0.buttons.matching(named).count > 0 }
        let page = visiblePage
        guard !page.isEmpty, foot.map({ page.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }) ?? true else {
            scroll(foot ?? copyPage, back: back)
            return
        }
        // Only where nothing covers it: a drag that starts on a bar moves nothing.
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let low = origin.withOffset(CGVector(dx: page.midX, dy: page.minY + page.height * 0.85))
        let high = origin.withOffset(CGVector(dx: page.midX, dy: page.minY + page.height * 0.15))
        let (from, to) = back ? (high, low) : (low, high)
        from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0.1)
    }

    /// Opens a page of the copy, which has this title.
    func openInCopy(_ label: String, isOnPage: Bool = true, title: String) throws {
        try tapCopy(label, isOnPage: isOnPage, to: title)
        try expect(app.navigationBars[title], "the page \(title)")
        try settle(title)
    }

    /// Back by one page of the copy, to the one with this title.
    func goBackInCopy(to title: String = "Copy on this iPhone") throws {
        let bar = app.navigationBars.firstMatch
        try expect(bar, "the bar of the copy")
        bar.buttons.firstMatch.tap()
        try expect(app.navigationBars[title], "the page \(title), on the way back")
        try settle(title)
    }

    /// Waits for something that says these words.
    func expectWords(_ words: String) throws {
        try expect(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch, words)
    }

    /// Types into the box with this name. One that grows is a text view to the system.
    func type(_ text: String, into box: String) throws {
        let boxes = [app.textFields[box], app.textViews[box]]
        guard let field = boxes.first(where: \.exists) else { throw Stuck("there is no \(box) to type in") }
        field.tap()
        field.typeText(text)
        try settle("\(text), typed")
    }

    /// The Mac is there again, and the chat comes back by itself.
    func bringMacBack() throws {
        try tapCopy("Bring your Mac back", isOnPage: true, to: "the chat, with the Mac there")
        let end = Date().addingTimeInterval(Self.patience)
        while age.exists, age.isHittable {
            guard Date() < end else { throw Stuck("the copy stayed though the Mac is back") }
            Self.pause()
        }
        try expect(app.buttons["Everything"].firstMatch, "the chat")
        try settle("the chat, after the copy")
    }

    // MARK: - Waiting and scrolling

    /// Looks before it waits, because `waitForExistence` only looks after a second.
    private func expect(_ element: XCUIElement, _ step: String) throws {
        guard element.exists || element.waitForExistence(timeout: Self.patience) else { throw Stuck("\(step) did not come") }
    }

    /// Waits until the screen stops changing, and returns it. What loads turns a spinner, so it is waited
    /// for too. Two pictures take a moment, where reading every element of a long chat takes seconds.
    @discardableResult
    func settle(_ step: String) throws -> Data {
        let end = Date().addingTimeInterval(Self.patience)
        var last = Self.picture()
        var changes = 0
        while Date() < end {
            Self.pause()
            let now = Self.picture()
            if now == last { return now }
            last = now
            changes += 1
            // A cursor blinks for as long as a field is typed in. Then the elements say what still moves.
            if changes.isMultiple(of: 8) {
                let before = try scene()
                Self.pause()
                if try scene() == before, !before.isLoading { return now }
            }
        }
        throw Stuck("\(step) did not come to rest")
    }

    /// Waits until the elements on the screen are at rest and `isReady` holds.
    func settle(_ step: String, until isReady: (Scene) -> Bool) throws {
        let end = Date().addingTimeInterval(Self.patience)
        var last: Scene?
        while Date() < end {
            let now = try scene()
            if now == last, !now.isLoading, isReady(now) { return }
            last = now
            Self.pause()
        }
        throw Stuck("\(step) did not come to rest")
    }

    /// Longer than the demo takes to answer, so two alike mean that nothing is on its way.
    private static func pause() { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }

    private static func picture() -> Data { XCUIScreen.main.screenshot().pngRepresentation }

    /// Scrolls until `element` can be tapped, back when it lies above.
    func reach(_ element: XCUIElement, _ step: String, in surface: XCUIElement) throws {
        for _ in 0..<12 {
            let isThere = element.exists
            if isThere, element.isHittable { return }
            scroll(surface, back: isThere && element.frame.midY < surface.frame.midY)
        }
        throw Stuck("\(step) is not on the screen")
    }

    /// Scrolls the page on. False when there was no more of it.
    func scrollOn(_ step: String, in surface: XCUIElement? = nil) throws -> Bool {
        let top = Self.picture()
        scroll(surface ?? app.scrollViews.firstMatch)
        return try settle(step) != top
    }

    /// Holds at the end of the drag, so the page stops where it was let go.
    private func scroll(_ surface: XCUIElement, back: Bool = false) {
        let low = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        let high = surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let (from, to) = back ? (high, low) : (low, high)
        from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0.1)
    }

    /// The part of the scrolling page that nothing covers.
    var visiblePage: CGRect {
        if age.exists {
            // The copy has its age over the page, and a box or a button under it.
            let page = copyPage.frame, low = page.maxY
            let search = app.textFields.matching(NSPredicate(format: "placeholderValue BEGINSWITH 'Search '")).firstMatch
            let foot = [app.scrollViews["Write something"], search, app.buttons["Reply"].firstMatch, app.buttons["Turn down"].firstMatch]
                .filter { $0.exists && $0.isHittable }.map(\.frame.minY).min() ?? low
            return CGRect(x: page.minX, y: age.frame.maxY, width: page.width, height: min(foot, low) - age.frame.maxY)
        }
        let page = app.scrollViews.firstMatch.frame
        let bar = app.navigationBars.firstMatch
        guard !bar.exists else {
            let top = max(page.minY, bar.frame.maxY)
            // The foot of an approval scrolls by itself, over the end of the page.
            let foot = app.scrollViews.element(boundBy: 1)
            let bottom = foot.exists && foot.frame.minY > top ? min(page.maxY, foot.frame.minY) : page.maxY
            return CGRect(x: page.minX, y: top, width: page.width, height: bottom - top)
        }
        // The chat scrolls under its own bars.
        let head = app.buttons["Everything"], foot = app.scrollViews["Shortcuts"]
        guard head.exists, foot.exists else { return page }
        return CGRect(x: page.minX, y: head.frame.maxY, width: page.width, height: foot.frame.minY - head.frame.maxY)
    }

    private func scene() throws -> Scene { Scene(try app.snapshot()) }
}

extension DemoApp {
    /// Everything that is named on the screen, a line each. The log is all there is to go by on CI.
    func describe() -> String {
        guard let parts = try? Scene(app.snapshot()).parts else { return "STUCK nothing can be read" }
        return parts.suffix(120).map { "STUCK \($0.type.rawValue) \($0.label.prefix(80)) \($0.frame.integral)" }.joined(separator: "\n")
    }
}

/// What is on the screen and where, taken in one go. Asking for each element by itself takes as long
/// every time.
struct Scene: Equatable {
    struct Part: Equatable {
        let type: XCUIElement.ElementType
        let label: String
        let frame: CGRect
        let isEnabled: Bool
    }

    private(set) var parts: [Part] = []

    @MainActor
    init(_ root: any XCUIElementSnapshot) { add(root) }

    var buttons: [Part] { parts.filter { $0.type == .button } }
    /// The labels of `LoadingNote`.
    var isLoading: Bool { parts.contains { $0.label == "Loading" || $0.label == "Still waiting for your Mac" } }

    /// A scroll bar comes and goes by itself.
    @MainActor
    private mutating func add(_ node: any XCUIElementSnapshot) {
        if !node.label.isEmpty, node.elementType != .scrollBar, !node.label.contains("scroll bar") {
            parts.append(Part(type: node.elementType, label: node.label, frame: node.frame, isEnabled: node.isEnabled))
        }
        for child in node.children { add(child) }
    }
}
