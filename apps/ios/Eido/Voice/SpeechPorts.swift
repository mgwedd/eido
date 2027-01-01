import Foundation

/// Why voice cannot run or stopped. The first two have a fix in the system Settings app.
enum VoiceNotice: Equatable, Sendable {
    case microphoneDenied
    case speechDenied
    /// Speech recognition is switched off by a restriction such as Screen Time.
    case speechRestricted
    /// No on-device model for the language, or the recogniser is unavailable. Audio never goes
    /// to a server, so recognition cannot run without it.
    case onDeviceUnavailable
    case recognitionFailed
    /// There is no microphone to listen with now, such as during a call.
    case microphoneUnavailable
    /// A phone call or another app took the microphone.
    case interrupted
    case questionTooLong

    /// True when the owner can fix it in Settings.
    var canOpenSettings: Bool {
        switch self {
        case .microphoneDenied, .speechDenied: true
        default: false
        }
    }
}

enum RecognitionEvent: Equatable, Sendable {
    /// The best transcription so far. It replaces the previous one.
    case partial(String)
    /// The transcription is complete, after `finish()` or when the recogniser ends the utterance.
    case final(String)
    /// The recogniser heard nothing before it gave up. Listening can start again.
    case noSpeech
    case failed(VoiceNotice)
}

/// Speech to text, on the device only. Audio and text stay in memory: an implementation writes
/// neither to disk nor to a log.
@MainActor
protocol SpeechRecognizing: AnyObject {
    /// Asks for microphone and speech-recognition permission when it is not decided yet.
    /// Returns nil when listening can start, else the reason it cannot.
    func authorize() async -> VoiceNotice?
    /// True when the app's own voice is kept out of what is heard, so listening can go on while it
    /// speaks. Known once a session has started.
    var cancelsEcho: Bool { get }
    /// Starts one recognition session. Events arrive until `stop()`; none after it.
    func start(_ handler: @escaping @MainActor (RecognitionEvent) -> Void)
    /// Ends the audio. The session answers with `.final` for what it heard.
    func finish()
    /// Tears the session down and releases the microphone. No event follows.
    func stop()
    /// `stop()`, and hands the audio session back to the system. Called when the loop ends.
    func release()
}

@MainActor
protocol SpeechSynthesizing: AnyObject {
    /// Speaks `text`. `completion` runs once, only when the speech ends on its own; `stop()`
    /// discards it.
    func speak(_ text: String, completion: @escaping @MainActor () -> Void)
    func stop()
}
