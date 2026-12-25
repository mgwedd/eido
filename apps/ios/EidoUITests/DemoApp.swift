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
    private static let patience: TimeInterval = 20

    let app: XCUIApplication

    /// Starts the app at its first screen.
    static func launch(_ look: Look) throws -> DemoApp {
        XCUIDevice.shared.appearance = look == .dark ? .dark : .light
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        switch look {
        case .light, .dark: break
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
        try settle("the first screen, after \(title)")
    }

    /// Back to the top of a page that was scrolled on.
    func scrollBack(_ step: String) throws {
        app.scrollViews.firstMatch.swipeDown()
        try settle(step)
    }

    /// Opens the demo from the first screen. The day is the first card in the chat.
    func enter() throws {
        try tapFirst("Try the demo")
        try expect(app.buttons["Everything"], "the demo's chat")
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
        try settle(title)
    }

    /// Opens the card at the end of the chat at full size.
    func openFull() throws {
        let buttons = app.buttons.matching(identifier: "Open full size")
        let count = buttons.count
        guard count > 0 else { throw Stuck("the last card has no way to full size") }
        buttons.element(boundBy: count - 1).tap()
        try expect(app.buttons["Close"], "the card at full size")
        try settle("the card at full size")
    }

    func close() throws {
        let button = app.buttons["Close"].firstMatch
        try expect(button, "Close")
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
        // Approving stays off for a moment after it opens, and a button that is off is drawn faint.
        try settle("the buttons of the approval in row \(index + 1)") { scene in
            scene.buttons.allSatisfy(\.isEnabled)
        }
    }

    /// Asks a question and waits for the answer to be written out.
    func ask(_ question: String) throws {
        // A text field that grows is a text view to the system.
        let field = app.textFields["Message eido"].exists ? app.textFields["Message eido"] : app.textViews["Message eido"]
        field.tap()
        field.typeText(question)
        app.buttons["Send"].firstMatch.tap()
        // The button says Stop for as long as the answer is on its way.
        try settle("the answer") { scene in scene.buttons.contains { $0.label == "Send" } }
    }

    // MARK: - Waiting and scrolling

    private func expect(_ element: XCUIElement, _ step: String) throws {
        guard element.waitForExistence(timeout: Self.patience) else { throw Stuck("\(step) did not come") }
    }

    /// Waits until nothing loads or moves any more, and until `isReady` holds.
    @discardableResult
    func settle(_ step: String, until isReady: (Scene) -> Bool = { _ in true }) throws -> Scene {
        let end = Date().addingTimeInterval(Self.patience)
        var last: Scene?
        while Date() < end {
            let now = try scene()
            if now == last, !now.isLoading, isReady(now) { return now }
            last = now
            // Longer than the demo takes to answer, so two alike mean that nothing is on its way.
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        throw Stuck("\(step) did not come to rest")
    }

    /// Scrolls until `element` can be tapped.
    func reach(_ element: XCUIElement, _ step: String, in surface: XCUIElement) throws {
        for _ in 0..<12 {
            if element.exists, element.isHittable { return }
            scroll(surface)
        }
        throw Stuck("\(step) is not on the screen")
    }

    /// Scrolls the page on. False when there was no more of it.
    func scrollOn(from top: Scene, _ step: String) throws -> Bool {
        scroll(app.scrollViews.firstMatch)
        return try settle(step) != top
    }

    /// Holds at the end of the drag, so the page stops where it was let go.
    private func scroll(_ surface: XCUIElement) {
        // The chat runs on under its header and its dock. A drag that starts there does not move it, and
        // one that is longer than what shows between them could pass a row by.
        let frame = surface.frame
        let shown = app.navigationBars.firstMatch.exists ? frame : frame.intersection(visiblePage)
        let free = shown.height < 100 ? frame : shown
        func point(_ part: CGFloat) -> XCUICoordinate {
            let y = (free.minY + free.height * part - frame.minY) / max(frame.height, 1)
            return surface.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y))
        }
        let from = point(0.8), to = point(0.25)
        from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0.1)
    }

    /// The part of the scrolling page that nothing covers. The chat runs on under its header and its dock.
    var visiblePage: CGRect {
        let page = app.scrollViews.firstMatch.frame
        let bar = app.navigationBars.firstMatch
        let header = app.otherElements["header"], dock = app.otherElements["dock"]
        var top = page.minY, bottom = page.maxY
        if bar.exists {
            top = max(top, bar.frame.maxY)
            // The foot of an approval scrolls by itself.
            let foot = app.scrollViews.element(boundBy: 1)
            if foot.exists, foot.frame.minY > top { bottom = min(bottom, foot.frame.minY) }
        } else {
            if header.exists { top = max(top, header.frame.maxY) }
            if dock.exists { bottom = min(bottom, dock.frame.minY) }
        }
        return CGRect(x: page.minX, y: top, width: page.width, height: max(bottom - top, 0))
    }

    private func scene() throws -> Scene { Scene(try app.snapshot()) }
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
