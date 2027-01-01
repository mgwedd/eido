import Foundation
import Testing

/// Reads the app's own sources, which a simulator can and an iPhone can't.
struct TextSizeTests {
    @Test("no text has a size of its own, so all of it grows with the size the owner chose")
    func fonts() throws {
        #if targetEnvironment(simulator)
        let app = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Eido")
        let files = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        var read = 0
        for case let file as URL in files where file.pathExtension == "swift" {
            read += 1
            for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") {
                // A symbol in a round mark takes its size from the mark, which grows by itself.
                let isMark = line.contains(".font(.system(size: size * ")
                let isFixed = [".system(size:", "Font.custom", ".custom(\"", "UIFont"].contains { line.contains($0) }
                #expect(!isFixed || isMark, "\(file.lastPathComponent): \(line)")
            }
        }
        #expect(read > 50)
        #endif
    }
}
