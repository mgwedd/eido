import Foundation
import Testing

@testable import Eido

struct Base64URLTests {
    @Test("encodes with the URL alphabet and no padding", arguments: [
        ([UInt8](), ""),
        ([0x00], "AA"),
        ([0xFB, 0xFF, 0xFE], "-__-"),
        ([0x66, 0x6F], "Zm8"),
        ([0x66, 0x6F, 0x6F], "Zm9v"),
    ] as [([UInt8], String)])
    func encode(bytes: [UInt8], expected: String) {
        #expect(Base64URL.encode(Data(bytes)) == expected)
    }

    @Test("decodes what it encodes")
    func decode() {
        #expect(Base64URL.decode("-__-") == Data([0xFB, 0xFF, 0xFE]))
        #expect(Base64URL.decode("Zm8") == Data([0x66, 0x6F]))
    }

    @Test("rejects padding and standard-alphabet characters", arguments: ["Zm8=", "+//+", "Zm 8", "Z"])
    func rejects(text: String) {
        #expect(Base64URL.decode(text) == nil)
    }
}
