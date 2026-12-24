import XCTest

/// The six App Store pictures, from the demo. CI makes them on the largest iPhone, the size Apple asks for.
@MainActor
final class StorePictureTests: XCTestCase {
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    func testStorePictures() {
        let demo = DemoApp.launch(.light)
        demo.enter()
        demo.openFull()
        keep("day")
        demo.close()

        demo.open("Waiting for you")
        let rows = demo.waitingRows
        for (word, name) in [("email", "email"), ("invitation", "event")] {
            guard let row = rows.first(where: { $0.localizedCaseInsensitiveContains(word) }) else {
                XCTFail("Nothing that waits is an \(name)")
                continue
            }
            demo.tapRow(row)
            keep(name)
            demo.close()
        }

        demo.ask("When is the workshop?")
        keep("answer")

        demo.open("Clean a text")
        demo.openFull()
        keep("clean")
        demo.close()

        demo.open("What eido did")
        demo.openFull()
        keep("did")
        demo.close()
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
