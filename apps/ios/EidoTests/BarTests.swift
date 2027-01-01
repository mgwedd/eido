import Foundation
import Testing

/// Reads the app's own sources, which a simulator can and an iPhone can't.
struct BarTests {
    @Test("every page with a title has a bar that its text does not show through")
    func solid() throws {
        #if targetEnvironment(simulator)
        let app = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Eido")
        let files = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        var titled = 0
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            let titles = source.components(separatedBy: ".navigationTitle(").count - 1
            let bars = source.components(separatedBy: ".solidBar(").count - 1
            titled += titles
            #expect(bars >= titles, "\(file.lastPathComponent)")
        }
        // Else nothing was looked at.
        #expect(titled > 0)
        #endif
    }

    @Test("every fold's label says how its lines stand, or the system centres them when they wrap")
    func folds() throws {
        #if targetEnvironment(simulator)
        let app = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Eido")
        let files = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        var folds = 0
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            let groups = source.components(separatedBy: "DisclosureGroup").count - 1
            let labels = source.components(separatedBy: ".leadingLines()").count - 1
            folds += groups
            #expect(labels >= groups, "\(file.lastPathComponent)")
        }
        // Else nothing was looked at.
        #expect(folds > 0)
        #endif
    }
}
