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
}
