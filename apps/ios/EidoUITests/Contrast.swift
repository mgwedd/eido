import XCTest

/// How far the words of an element stand out, by the formula of WCAG 2, read from its picture.
@MainActor
enum Contrast {
    /// The colour that fills most of the picture against the one that stands out most from it. A colour that
    /// only a few dots have counts for nothing. Nil when there is no picture to read.
    static func measured(_ element: XCUIElement) -> Double? {
        guard element.exists, let image = element.screenshot().image.cgImage else { return nil }
        let width = image.width, height = image.height
        var dots = [UInt8](repeating: 0, count: width * height * 4)
        guard width > 0, height > 0, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let isDrawn = dots.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(
                data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard isDrawn else { return nil }
        var counts: [UInt32: Int] = [:]
        for dot in stride(from: 0, to: dots.count, by: 4) {
            let color = UInt32(dots[dot]) << 16 | UInt32(dots[dot + 1]) << 8 | UInt32(dots[dot + 2])
            counts[color, default: 0] += 1
        }
        guard let ground = counts.max(by: { $0.value < $1.value })?.key else { return nil }
        let enough = max(12, width * height / 2000)
        return counts.filter { $0.value >= enough }.keys.map { ratio($0, ground) }.max()
    }

    private static func ratio(_ one: UInt32, _ other: UInt32) -> Double {
        let both = [light(one), light(other)].sorted()
        return (both[1] + 0.05) / (both[0] + 0.05)
    }

    private static func light(_ color: UInt32) -> Double {
        func part(_ shift: UInt32) -> Double {
            let value = Double(color >> shift & 0xFF) / 255
            return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * part(16) + 0.7152 * part(8) + 0.0722 * part(0)
    }
}
