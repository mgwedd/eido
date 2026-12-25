import XCTest

/// Walks through the demo and keeps a picture of every main screen, in light, in dark and in large
/// text. CI saves them with the run, so a change to how the app looks can be seen before it merges.
@MainActor
final class PictureTests: PictureWalk {
    /// One walk for both looks: turning the look over takes seconds, and a walk takes many minutes.
    func testLightAndDark() throws { try walk(.light) { try screens($0) } }
    func testLargeText() throws { try walk(.large) { try screens($0) } }

    private func screens(_ demo: DemoApp) throws {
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

        try demo.open("Waiting for you")
        try keep("waiting", demo)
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
        try keepAll("approve-several", demo)
        try demo.close()

        try demo.open("Waiting for you")
        try demo.decide()
        try keep("decided", demo)
        try demo.close()

        for (title, name) in [("Bills and dates", "bills"), ("Replies you owe", "replies"), ("Documents", "documents"),
                              ("Money", "money"), ("Past chats", "chats"), ("You and your accounts", "you"),
                              ("Passkeys and devices", "devices"), ("Look and alerts", "look"),
                              ("Set up eido", "guide"), ("Update eido", "update"), ("Is eido healthy", "health"),
                              ("Recovery", "recovery")] {
            try demo.open(title)
            try keep(name, demo)
        }
        for (title, name) in [("What eido did", "did"), ("Who gets what", "access"), ("Clean a text", "clean"),
                              ("Connections", "connections")] {
            try demo.open(title)
            try keep(name, demo)
            try demo.openFull()
            try keepAll("\(name)-full", demo)
            try demo.close()
        }

        try demo.open("Who gets what")
        try demo.openRule()
        try keepAll("access-rule", demo)
        try demo.stopRule()
        try keepAll("access-change", demo)
        try demo.close()
        try demo.close()

        try demo.open("What eido did")
        try demo.openRun()
        try keepAll("run", demo)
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
}
