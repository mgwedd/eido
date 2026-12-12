import Foundation
import Speech
import Testing

@testable import Eido

@MainActor
struct DeviceSpeechTests {
    @Test("every recognition request is on-device only")
    func onDeviceOnly() {
        let request = DeviceSpeechRecognizer.makeRequest()
        #expect(request.requiresOnDeviceRecognition)
        #expect(request.shouldReportPartialResults)
    }

    @Test("voice code writes no logs and no files: audio and text stay in memory")
    func noLogsNoFiles() throws {
        let voice = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Eido/Voice")
        let files = try FileManager.default.contentsOfDirectory(at: voice, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" }
        #expect(files.map(\.lastPathComponent).contains("DeviceSpeechRecognizer.swift"))
        let forbidden = [
            "print(", "NSLog", "os_log", "Logger", "OSLog", "dump(", "debugPrint", "FileManager", "AVAudioFile",
            "SFSpeechURLRecognitionRequest", "UserDefaults", "Keychain", ".write(", "FileHandle",
        ]
        for file in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            for token in forbidden where source.contains(token) {
                Issue.record("\(file.lastPathComponent) uses \(token)")
            }
        }
    }
}
