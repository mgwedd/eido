import Foundation
import Observation

/// Where the hands-free loop is.
enum VoiceState: Equatable {
    case idle
    /// The microphone is open. `heard` is the transcription so far.
    case listening(heard: String)
    /// The question went to Ask and the answer has not come back.
    case thinking
    /// The answer is being read. The microphone stays open so the owner can speak over it, where the
    /// app's own voice can be kept out of it.
    case speaking
}

/// Tap to talk, then a loop: listen, ask, speak the whole answer, listen again, until the owner
/// stops it. Speaking over the answer stops it and starts the next turn.
///
/// Whatever is heard is only ever a question for Ask, sent as a spoken one, so core lets no change
/// that comes of it run by itself. Nothing here approves, signs or confirms: a spoken "yes" or
/// "approve" is just another question, and every change waits for a press. The transcript lives in
/// this object and is dropped when the turn ends.
@MainActor
@Observable
final class VoiceLoop {
    struct Timings: Sendable {
        /// Silence after the last words that ends the question.
        var silence: Duration = .milliseconds(1500)
        /// Nothing said at all: the loop stops and releases the microphone.
        var idle: Duration = .seconds(120)
    }

    private(set) var state: VoiceState = .idle
    private(set) var notice: VoiceNotice?

    private let recognizer: any SpeechRecognizing
    private let synthesizer: any SpeechSynthesizing
    private let ask: AskModel
    private let timings: Timings

    /// Bumped by every stop, so a late answer, event or timer from an earlier run is ignored.
    private var run = 0
    private var silenceTimer: Task<Void, Never>?
    private var idleTimer: Task<Void, Never>?
    private var asking: Task<Void, Never>?

    init(
        recognizer: any SpeechRecognizing, synthesizer: any SpeechSynthesizing, ask: AskModel,
        timings: Timings = Timings()
    ) {
        self.recognizer = recognizer
        self.synthesizer = synthesizer
        self.ask = ask
        self.timings = timings
    }

    var isActive: Bool { state != .idle }
    /// Whether words spoken over the answer are heard.
    var hearsOverSpeech: Bool { recognizer.cancelsEcho }

    /// The talk button: starts the loop when idle, stops it otherwise.
    func toggle() async {
        if isActive { stop() } else { await start() }
    }

    func start() async {
        guard state == .idle else { return }
        notice = nil
        state = .listening(heard: "")
        let current = run
        let refusal = await recognizer.authorize()
        guard current == run else { return }
        if let refusal {
            stop()
            notice = refusal
            return
        }
        listen()
    }

    /// Ends the loop from any state: the question in flight is stopped, speech stops and the
    /// microphone is released.
    func stop() {
        run += 1
        cancelTimers()
        asking?.cancel()
        asking = nil
        if state == .thinking { ask.cancel() }
        synthesizer.stop()
        recognizer.release()
        state = .idle
    }

    // MARK: Listening

    private func listen() {
        state = .listening(heard: "")
        startRecognizer()
        armIdleTimer()
    }

    private func startRecognizer() {
        let current = run
        recognizer.start { [weak self] event in
            guard let self, current == self.run else { return }
            self.handle(event)
        }
    }

    private func handle(_ event: RecognitionEvent) {
        switch (state, event) {
        case (.listening, .partial(let text)):
            guard !text.isEmpty else { return }
            idleTimer?.cancel()
            state = .listening(heard: text)
            armSilenceTimer()
        case (.listening, .final(let text)), (.speaking, .final(let text)):
            let question = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if question.isEmpty {
                resume()
            } else {
                submit(question)
            }
        case (.speaking, .partial(let text)):
            // The first words heard over the answer: the answer stops and this is the next turn.
            guard !text.isEmpty else { return }
            synthesizer.stop()
            state = .listening(heard: text)
            armSilenceTimer()
        case (.listening, .noSpeech), (.speaking, .noSpeech):
            resume()
        case (_, .failed(let reason)):
            guard state != .idle, state != .thinking else { return }
            stop()
            notice = reason
        default:
            break
        }
    }

    /// The recogniser ended with nothing to ask; open a new session. Words heard without a
    /// question are dropped and the idle timeout runs again, so the loop cannot listen forever.
    private func resume() {
        recognizer.stop()
        if case .listening(let heard) = state, !heard.isEmpty {
            listen()
        } else {
            startRecognizer()
        }
    }

    private func armSilenceTimer() {
        silenceTimer?.cancel()
        let current = run
        silenceTimer = Task { [timings] in
            try? await Task.sleep(for: timings.silence)
            guard !Task.isCancelled, current == run else { return }
            recognizer.finish()
        }
    }

    private func armIdleTimer() {
        idleTimer?.cancel()
        let current = run
        idleTimer = Task { [timings] in
            try? await Task.sleep(for: timings.idle)
            guard !Task.isCancelled, current == run, state == .listening(heard: "") else { return }
            stop()
        }
    }

    private func cancelTimers() {
        silenceTimer?.cancel()
        silenceTimer = nil
        idleTimer?.cancel()
        idleTimer = nil
    }

    // MARK: Asking and speaking

    private func submit(_ question: String) {
        cancelTimers()
        synthesizer.stop()
        recognizer.stop()
        guard question.count <= AskModel.maxQuestionLength else {
            stop()
            notice = .questionTooLong
            return
        }
        state = .thinking
        let current = run
        asking = Task {
            let outcome = await ask.sendSpoken(question)
            guard !Task.isCancelled, current == run else { return }
            switch outcome {
            case .answered(let answer): speak(SpokenText.make(from: answer))
            case .failed(let failure): speak(AskPresentation.message(for: failure))
            case .pending, .streaming, .restored, .stopped, nil: listen()
            }
        }
    }

    private func speak(_ text: String) {
        guard !text.isEmpty else {
            listen()
            return
        }
        state = .speaking
        let current = run
        synthesizer.speak(text) { [weak self] in
            guard let self, current == self.run, self.state == .speaking else { return }
            self.recognizer.stop()
            self.listen()
        }
        // Without an echo canceller the loop would take its own voice for the next question.
        if hearsOverSpeech { startRecognizer() }
    }
}
