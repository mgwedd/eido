import AVFoundation
import Speech

/// Carries a non-Sendable audio object into the audio thread's tap. Only the tap touches it.
private final class TapBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

/// Speech recognition on the device. Audio goes from the microphone into the recogniser in
/// memory and is never recorded to a file; the request is on-device only, so no audio leaves
/// the phone. Nothing here logs.
@MainActor
final class DeviceSpeechRecognizer: SpeechRecognizing {
    private let recognizer: SFSpeechRecognizer?
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var interruption: (any NSObjectProtocol)?
    /// Bumped by every start and stop, so a late callback from an old session is dropped.
    private var session = 0
    private var latest = ""
    private var tapInstalled = false

    init(locale: Locale = .current) {
        recognizer = SFSpeechRecognizer(locale: locale)
    }

    /// The request every session uses. `requiresOnDeviceRecognition` is what keeps audio on the
    /// phone: with it set the system never falls back to Apple's servers.
    static func makeRequest() -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        return request
    }

    // MARK: Permission

    func authorize() async -> VoiceNotice? {
        let speech = await withCheckedContinuation { (continuation: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
        }
        switch speech {
        case .authorized: break
        case .restricted: return .speechRestricted
        default: return .speechDenied
        }
        guard await AVAudioApplication.requestRecordPermission() else { return .microphoneDenied }
        guard let recognizer, recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
            return .onDeviceUnavailable
        }
        return nil
    }

    // MARK: Session

    func start(_ handler: @escaping @MainActor (RecognitionEvent) -> Void) {
        stop()
        guard let recognizer else {
            handler(.failed(.onDeviceUnavailable))
            return
        }
        session += 1
        let current = session
        latest = ""
        let request = Self.makeRequest()
        self.request = request
        do {
            try configureAudio(feeding: request)
        } catch {
            teardown()
            handler(.failed(.recognitionFailed))
            return
        }
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failure = error.map(Self.failure(for:))
            Task { @MainActor [weak self] in
                guard let self, current == self.session else { return }
                if let text, !text.isEmpty { self.latest = text }
                if isFinal {
                    handler(.final(self.latest))
                } else if let failure {
                    switch failure {
                    case .noSpeech where !self.latest.isEmpty: handler(.final(self.latest))
                    default: handler(failure.event)
                    }
                } else if let text {
                    handler(.partial(text))
                }
            }
        }
        interruption = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                .flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began
            guard began else { return }
            Task { @MainActor [weak self] in
                guard let self, current == self.session else { return }
                handler(.failed(.interrupted))
            }
        }
    }

    func finish() {
        request?.endAudio()
        removeTap()
    }

    func stop() {
        session += 1
        task?.cancel()
        task = nil
        request?.endAudio()
        request = nil
        teardown()
        latest = ""
    }

    private func teardown() {
        if let interruption { NotificationCenter.default.removeObserver(interruption) }
        interruption = nil
        removeTap()
    }

    private func removeTap() {
        guard tapInstalled else { return }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        tapInstalled = false
    }

    func release() {
        stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Opens the microphone and feeds each buffer to the request. The echo canceller keeps the
    /// spoken answer out of what is heard, so speaking over the answer is recognised as speech.
    private func configureAudio(feeding request: SFSpeechAudioBufferRecognitionRequest) throws {
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(
            .playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try audio.setActive(true)
        let input = engine.inputNode
        // Without voice processing the answer would be heard as the owner speaking. It can fail on
        // hardware that has none; recognition still works, barge-in then relies on the earpiece.
        try? input.setVoiceProcessingEnabled(true)
        let sink = TapBox(request)
        input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { buffer, _ in
            sink.value.append(buffer)
        }
        tapInstalled = true
        engine.prepare()
        try engine.start()
    }

    // MARK: Errors

    private enum Failure {
        case noSpeech
        case other

        var event: RecognitionEvent {
            switch self {
            case .noSpeech: .noSpeech
            case .other: .failed(.recognitionFailed)
            }
        }
    }

    /// The Speech framework reports "no speech detected" as code 1110 in
    /// `kAFAssistantErrorDomain`; it is not a failure.
    private static func failure(for error: any Error) -> Failure {
        let nsError = error as NSError
        return nsError.domain == "kAFAssistantErrorDomain" && nsError.code == 1110 ? .noSpeech : .other
    }
}
