import AVFoundation

/// Reads text aloud with the system voice. The text is passed to the system and kept nowhere
/// else; nothing is logged.
@MainActor
final class DeviceSpeechSynthesizer: NSObject, SpeechSynthesizing, AVSpeechSynthesizerDelegate {
    private let synthesizer = AVSpeechSynthesizer()
    private var current: ObjectIdentifier?
    private var completion: (@MainActor () -> Void)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func speak(_ text: String, completion: @escaping @MainActor () -> Void) {
        stop()
        let utterance = AVSpeechUtterance(string: text)
        current = ObjectIdentifier(utterance)
        self.completion = completion
        synthesizer.speak(utterance)
    }

    func stop() {
        completion = nil
        current = nil
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    }

    nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
    ) {
        let finished = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, finished == current, let completion else { return }
            self.completion = nil
            current = nil
            completion()
        }
    }
}
