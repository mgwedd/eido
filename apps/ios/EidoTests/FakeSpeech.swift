import Foundation

@testable import Eido

/// Plays the recogniser's part: the test says what was heard, and `finish()` ends the utterance
/// with the last words, as the real one does.
@MainActor
final class FakeRecognizer: SpeechRecognizing {
    var permission: VoiceNotice?
    var cancelsEcho = true
    /// Held until the test opens it, to stop the loop while the permission prompt is up.
    var holdPermission = false
    private var permissionGate: CheckedContinuation<Void, Never>?

    private(set) var startCount = 0
    private(set) var finishCount = 0
    private(set) var stopCount = 0
    private(set) var releaseCount = 0
    private(set) var isRunning = false
    private var handler: (@MainActor (RecognitionEvent) -> Void)?
    private var heard = ""

    func authorize() async -> VoiceNotice? {
        if holdPermission { await withCheckedContinuation { permissionGate = $0 } }
        return permission
    }

    func releasePermissionPrompt() {
        permissionGate?.resume()
        permissionGate = nil
    }

    func start(_ handler: @escaping @MainActor (RecognitionEvent) -> Void) {
        startCount += 1
        isRunning = true
        heard = ""
        self.handler = handler
    }

    func finish() {
        finishCount += 1
        guard isRunning else { return }
        handler?(.final(heard))
    }

    func stop() {
        stopCount += 1
        isRunning = false
        handler = nil
    }

    func release() {
        releaseCount += 1
        stop()
    }

    /// The owner says words; only a running session hears them.
    func hear(_ words: String) {
        guard isRunning else { return }
        heard = words
        handler?(.partial(words))
    }

    func emit(_ event: RecognitionEvent) {
        guard isRunning else { return }
        handler?(event)
    }
}

@MainActor
final class FakeSynthesizer: SpeechSynthesizing {
    private(set) var spoken: [String] = []
    private(set) var stopCount = 0
    private(set) var isSpeaking = false
    private var completion: (@MainActor () -> Void)?

    func speak(_ text: String, completion: @escaping @MainActor () -> Void) {
        spoken.append(text)
        isSpeaking = true
        self.completion = completion
    }

    func stop() {
        stopCount += 1
        isSpeaking = false
        completion = nil
    }

    /// The speech ran to its end.
    func finishSpeaking() {
        isSpeaking = false
        let done = completion
        completion = nil
        done?()
    }
}
