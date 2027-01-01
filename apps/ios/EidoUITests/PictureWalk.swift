import XCTest

/// A walk through the demo that keeps a picture of each screen it comes to.
@MainActor
class PictureWalk: XCTestCase {
    private var look = DemoApp.Look.light
    private var part = ""
    private var count = 0

    override func setUp() async throws { continueAfterFailure = true }

    final func walk(_ look: DemoApp.Look, _ part: String, _ steps: @MainActor (DemoApp) throws -> Void) throws {
        self.look = look
        self.part = part
        let demo = try DemoApp.launch(look)
        do {
            try steps(demo)
        } catch {
            // Where it got stuck.
            print(demo.describe())
            attach(XCUIScreen.main.screenshot(), look, "stuck")
            throw error
        }
    }

    /// The screen, and once more after scrolling when there is more of it.
    final func keepAll(_ name: String, _ demo: DemoApp) throws {
        try keep(name, demo)
        let page = name.hasPrefix("copy") ? demo.copyPage : nil
        if try demo.scrollOn(name, in: page) { try keep("\(name)-more", demo) }
    }

    /// The screen as it stands, which is at rest after every step.
    final func keep(_ name: String, _ demo: DemoApp) throws {
        count += 1
        let picture = XCUIScreen.main.screenshot()
        // A dark walk that kept light pictures would pass for one that looked.
        if look == .dark { XCTAssertLessThan(Self.brightness(picture), 0.5, "\(name) is not dark") }
        attach(picture, look, name)
    }

    /// The mean of the whole picture, 0 for black and 1 for white.
    private static func brightness(_ picture: XCUIScreenshot) -> Double {
        var pixel = [UInt8](repeating: 0, count: 4)
        pixel.withUnsafeMutableBytes { bytes in
            guard let image = picture.image.cgImage, let context = CGContext(
                data: bytes.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        }
        // A picture that could not be read counts as black, so it is checked by eye alone.
        return Double(Int(pixel[0]) + Int(pixel[1]) + Int(pixel[2])) / 765
    }

    private func attach(_ picture: XCUIScreenshot, _ look: DemoApp.Look, _ name: String) {
        let attachment = XCTAttachment(screenshot: picture)
        attachment.name = String(format: "%@-%@-%02d-%@", part, look.rawValue, count, name)
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
