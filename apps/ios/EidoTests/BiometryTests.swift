import Foundation
import LocalAuthentication
import Testing

@testable import Eido

struct BiometryTests {
    @Test("the words and the mark are those of what the iPhone has, and Face ID where the system names none", arguments: [
        (LABiometryType.faceID, "Face ID", "faceid"), (.touchID, "Touch ID", "touchid"), (.none, "Face ID", "faceid"),
    ])
    func words(type: LABiometryType, name: String, symbol: String) {
        #expect(Biometry(type).name == name)
        #expect(Biometry(type).symbol == symbol)
    }

    @Test("no other file says which one it is, or shows its mark")
    func onePlace() throws {
        let app = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appending(path: "Eido")
        let files = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        var read = 0
        for case let file as URL in files where file.pathExtension == "swift" && file.lastPathComponent != "Biometry.swift" {
            read += 1
            for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") {
                let code = line.trimmingCharacters(in: .whitespaces)
                guard !code.hasPrefix("//") else { continue }
                for word in ["Face ID", "Touch ID", "\"faceid\"", "\"touchid\""] where code.contains(word) {
                    Issue.record("\(file.lastPathComponent) says \(word): \(code)")
                }
            }
        }
        #expect(read > 100)
    }
}
