import AVFoundation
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

    @Test("what the microphone heard is taken on the audio thread, away from the main one")
    func feedsOffMain() async {
        let feed = DeviceSpeechRecognizer.feed(DeviceSpeechRecognizer.makeRequest())
        let wasFed = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            DispatchQueue.global().async {
                guard let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1),
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)
                else { return continuation.resume(returning: false) }
                buffer.frameLength = 1024
                feed(buffer, AVAudioTime(hostTime: 0))
                continuation.resume(returning: !Thread.isMainThread)
            }
        }
        #expect(wasFed)
    }

    @Test("a microphone with an empty format is not listened to", arguments: [
        (0.0, 1, false), (48_000.0, 0, false), (0.0, 0, false), (48_000.0, 1, true),
    ] as [(Double, AVAudioChannelCount, Bool)])
    func emptyFormat(rate: Double, channels: AVAudioChannelCount, isUsable: Bool) {
        #expect(DeviceSpeechRecognizer.canHear(sampleRate: rate, channels: channels) == isUsable)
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

    @Test("no code of the app writes to a log, to a file or to Spotlight")
    func appKeepsNothing() throws {
        let app = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Eido")
        let walk = try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        let files = walk.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(files.map(\.lastPathComponent).contains("AppModel.swift"))
        let forbidden = [
            #"\b(print|debugPrint|dump|NSLog|os_log)\("#, #"\b(Logger|OSLog|OSSignposter)\b"#,
            #"\b(FileManager|FileHandle|OutputStream|AVAudioFile|NSKeyedArchiver|SwiftData|CoreData)\b"#,
            #"\.write\(|\bfopen\(|\bcreateFile\("#,
            #"\b(CoreSpotlight|CSSearchableIndex|CSSearchableItem|NSUserActivity|IndexedEntity)\b"#,
        ]
        // The one thing that is called "write" and is none: the demo adds to its record, which is in memory.
        let inMemory = ["DemoAccess.swift", "DemoActivity.swift"]
        // The one deliberate exception (ADR 0016): the sealed copy for when the Mac is away. These files keep it,
        // and may use files and nothing else. PocketKey keeps its key in the keychain, which is called "write" too.
        let keepsTheCopy = ["PocketStore.swift", "PocketOutbox.swift", "DemoIPhone.swift"]
        let fileUse = forbidden[2...3]
        for file in files {
            var source = try String(contentsOf: file, encoding: .utf8)
            if inMemory.contains(file.lastPathComponent) {
                source = source.replacingOccurrences(of: "world.activity.write(", with: "")
            }
            if file.lastPathComponent == "PocketKey.swift" {
                source = source.replacingOccurrences(of: "item.write(kept)", with: "")
            }
            for pattern in forbidden where !(keepsTheCopy.contains(file.lastPathComponent) && fileUse.contains(pattern)) {
                if let found = source.range(of: pattern, options: .regularExpression) {
                    Issue.record("\(file.lastPathComponent) uses \(source[found])")
                }
            }
        }
    }
}
