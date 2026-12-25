import XCTest

/// The six App Store pictures, from the demo. CI makes them on the largest iPhone, the size Apple asks for.
@MainActor
final class StorePictureTests: XCTestCase {
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    func testStorePictures() throws {
        let demo = try DemoApp.launch(.light)
        try demo.enter()
        try demo.openFull()
        keep("day")
        try demo.close()

        try demo.open("Waiting for you")
        let rows = try demo.waitingRows()
        for (word, name) in [("email", "email"), ("invitation", "event")] {
            guard let index = rows.firstIndex(where: { $0.localizedCaseInsensitiveContains(word) }) else {
                throw Stuck("nothing that waits is an \(name)")
            }
            try demo.openRow(index)
            keep(name)
            try demo.close()
        }

        try demo.send("When is the workshop?")
        try demo.expectOutsideQuestion()
        try demo.stayOnMac()
        keep("answer")

        try demo.open("Clean a text")
        try demo.openFull()
        keep("clean")
        try demo.close()

        try demo.open("What eido did")
        try demo.openFull()
        keep("did")
        try demo.close()
    }

    private func keep(_ name: String) {
        count += 1
        let picture = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = "store-\(Int(picture.image.size.width * picture.image.scale))-\(count)-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
