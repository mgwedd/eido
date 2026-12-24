import XCTest

/// The app on a simulated iPhone, opened into its demo, so every test sees the same made-up data.
@MainActor
struct DemoApp {
    enum Look: String { case light, dark, large }

    let app: XCUIApplication

    /// Starts the app at its first screen.
    static func launch(_ look: Look) -> DemoApp {
        XCUIDevice.shared.appearance = look == .dark ? .dark : .light
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        if look == .large {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
        }
        app.launch()
        return DemoApp(app: app)
    }

    /// Taps a button of the first screen. In large text it can be further down.
    func tapFirst(_ title: String) {
        let button = app.buttons[title]
        for _ in 0..<4 where !(button.waitForExistence(timeout: 10) && button.isHittable) { app.swipeUp() }
        button.tap()
    }

    /// Opens a page from the first screen, and waits for its title.
    func openPage(_ button: String, title: String) {
        tapFirst(button)
        XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 10), "\(title) did not open")
        settle()
    }

    /// Back to the first screen from the page with this title.
    func goBack(from title: String) {
        app.navigationBars[title].buttons.firstMatch.tap()
        XCTAssertTrue(app.buttons["Try the demo"].waitForExistence(timeout: 10), "\(title) did not close")
        settle()
    }

    /// Opens the demo from the first screen. The day is the first card in the chat.
    func enter() {
        tapFirst("Try the demo")
        XCTAssertTrue(app.buttons["Everything"].waitForExistence(timeout: 10), "The demo did not open")
        settle()
    }

    /// Opens a thing from the Everything list. Its card lands in the chat.
    func open(_ title: String) {
        app.buttons["Everything"].firstMatch.tap()
        let row = app.collectionViews.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        for _ in 0..<5 where !(row.waitForExistence(timeout: 2) && row.isHittable) { app.swipeUp() }
        guard row.exists else { return XCTFail("\(title) is not in Everything") }
        row.tap()
        settle()
    }

    /// Opens the card at the end of the chat at full size.
    func openFull() {
        let button = app.buttons.matching(identifier: "Open full size").allElementsBoundByIndex.last { $0.isHittable }
        guard let button else { return XCTFail("The card has no way to full size") }
        button.tap()
        settle()
    }

    func close() {
        let button = app.buttons["Close"].firstMatch
        guard button.waitForExistence(timeout: 5) else { return XCTFail("Nothing to close") }
        button.tap()
        settle()
    }

    /// The rows of what waits, as VoiceOver names them.
    var waitingRows: [String] {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Waits for you, '")).allElementsBoundByIndex.map(\.label)
    }

    func tapRow(_ label: String) {
        let row = app.buttons[label].firstMatch
        for _ in 0..<4 where !row.isHittable { app.swipeUp() }
        row.tap()
        settle()
    }

    /// Asks a question and waits for the answer to be written out.
    func ask(_ question: String) {
        // A text field that grows is a text view to the system.
        let field = app.textFields["Message eido"].exists ? app.textFields["Message eido"] : app.textViews["Message eido"]
        field.tap()
        field.typeText(question)
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Send"].waitForExistence(timeout: 15), "The answer did not end")
        settle()
    }

    /// Lets the demo's answers arrive and the motion end.
    func settle() { RunLoop.current.run(until: Date().addingTimeInterval(1.2)) }
}
