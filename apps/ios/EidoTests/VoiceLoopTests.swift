import Foundation
import Testing

@testable import Eido

@MainActor
struct VoiceLoopTests {
    private let server: FakeServer
    private let recognizer = FakeRecognizer()
    private let synthesizer = FakeSynthesizer()
    private let ask: AskModel
    private let loop: VoiceLoop

    private init(
        silence: Duration = .milliseconds(20), idle: Duration = .seconds(60),
        transport: (any HTTPTransport)? = nil
    ) throws {
        server = FakeServer(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), now: Date())
        let origin = server.origin
        let core = CoreClient(api: APIClient(origin: origin, transport: transport ?? server.transport))
        ask = AskModel(core: core, onRefused: { false })
        loop = VoiceLoop(
            recognizer: recognizer, synthesizer: synthesizer, ask: ask,
            timings: VoiceLoop.Timings(silence: silence, idle: idle))
    }

    /// Starts the loop and says one question; the silence timer then ends it.
    private func askAloud(_ words: String) async {
        await loop.start()
        recognizer.hear(words)
    }

    // MARK: A spoken question gets a spoken answer

    @Test("a spoken question is asked and its answer is spoken once, without the citation tag")
    func spokenExchange() async throws {
        let t = try Self()
        await t.askAloud("When is the invoice due?")
        #expect(t.loop.state == .listening(heard: "When is the invoice due?"))
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(t.server.askQuestions == ["When is the invoice due?"])
        #expect(t.synthesizer.spoken == ["The invoice is due Friday."])
        #expect(t.ask.entries.map(\.question) == ["When is the invoice due?"])
    }

    @Test("a spoken question says that it was spoken, so core asks no AI outside eido")
    func saysSpoken() async throws {
        let t = try Self()
        await t.askAloud("When is the invoice due?")
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(askBodies(t.server.transport).map { $0["spoken"] as? Bool } == [true])
    }

    @Test("the loop walks idle, listening, thinking, speaking and back to listening")
    func states() async throws {
        let gate = AsyncGate()
        let t = try Self(transport: FakeTransport { _ in
            gate.wait()
            return (200, Data(FakeServer.answeredBody.utf8))
        })
        #expect(t.loop.state == .idle)
        await t.loop.start()
        #expect(t.loop.state == .listening(heard: ""))
        #expect(t.recognizer.isRunning)
        t.recognizer.hear("question")
        #expect(await waitUntil { t.loop.state == .thinking })
        #expect(!t.recognizer.isRunning)
        gate.open()
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(t.recognizer.isRunning)
        t.synthesizer.finishSpeaking()
        #expect(t.loop.state == .listening(heard: ""))
        #expect(t.recognizer.isRunning)
    }

    @Test("after the answer the loop listens again and answers the next question")
    func handsFree() async throws {
        let t = try Self()
        await t.askAloud("first")
        #expect(await waitUntil { t.loop.state == .speaking })
        t.synthesizer.finishSpeaking()
        t.recognizer.hear("second")
        #expect(await waitUntil { t.synthesizer.spoken.count == 2 })
        #expect(t.server.askQuestions == ["first", "second"])
    }

    @Test("silence after the last words ends the question; words alone do not")
    func silenceEndsQuestion() async throws {
        let t = try Self(silence: .seconds(30))
        await t.askAloud("still talking")
        try await Task.sleep(for: .milliseconds(100))
        #expect(t.recognizer.finishCount == 0)
        #expect(t.server.askQuestions.isEmpty)
        #expect(t.loop.state == .listening(heard: "still talking"))
    }

    @Test("a failed question is spoken as its plain message, then the loop listens again")
    func failureIsSpoken() async throws {
        let t = try Self()
        t.server.configure(reachable: false)
        await t.askAloud("q")
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(t.synthesizer.spoken == ["Can't reach your Mac."])
        t.synthesizer.finishSpeaking()
        #expect(t.loop.state == .listening(heard: ""))
    }

    @Test("an empty or no-match answer speaks the reason, not nothing")
    func noMatchSpoken() async throws {
        let t = try Self()
        t.server.configure(askBody: """
        {"status":"no_match","answer":"","citations":[],"coverage":{"searched":3,"matched":0,"readInFull":0,
        "label":"x"},"figures":[],"possiblyTruncated":false,"reason":"No mail from Sam."}
        """)
        await t.askAloud("q")
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(t.synthesizer.spoken == ["No mail from Sam."])
    }

    // MARK: Barge-in

    @Test("the first words heard over the answer stop the speech and start the next turn")
    func bargeIn() async throws {
        let t = try Self()
        await t.askAloud("first")
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(t.synthesizer.isSpeaking)
        t.recognizer.hear("wait")
        #expect(!t.synthesizer.isSpeaking)
        #expect(t.loop.state == .listening(heard: "wait"))
        #expect(await waitUntil { t.server.askQuestions == ["first", "wait"] })
    }

    @Test("silence while the answer plays is not a barge-in")
    func noBargeInOnSilence() async throws {
        let t = try Self()
        await t.askAloud("first")
        #expect(await waitUntil { t.loop.state == .speaking })
        t.recognizer.emit(.partial(""))
        t.recognizer.emit(.noSpeech)
        #expect(t.loop.state == .speaking)
        #expect(t.synthesizer.isSpeaking)
        #expect(t.recognizer.isRunning)
    }

    @Test("where its own voice can't be kept out, the loop listens only once the answer has ended")
    func noEchoCanceller() async throws {
        let t = try Self()
        t.recognizer.cancelsEcho = false
        await t.askAloud("first")
        #expect(await waitUntil { t.loop.state == .speaking })
        #expect(!t.recognizer.isRunning)
        // What the loudspeaker says reaches nobody.
        t.recognizer.hear("The invoice is due Friday.")
        #expect(t.loop.state == .speaking)
        t.synthesizer.finishSpeaking()
        #expect(t.loop.state == .listening(heard: ""))
        #expect(t.recognizer.isRunning)
        #expect(t.server.askQuestions == ["first"])
    }

    // MARK: Stop

    @Test("stop while listening closes the microphone and clears what was heard")
    func stopListening() async throws {
        let t = try Self()
        await t.loop.start()
        t.recognizer.hear("half a sentence")
        t.loop.stop()
        #expect(t.loop.state == .idle)
        #expect(!t.recognizer.isRunning)
        #expect(t.recognizer.releaseCount == 1)
        try await Task.sleep(for: .milliseconds(100))
        #expect(t.server.askQuestions.isEmpty)
    }

    @Test("stop while thinking withdraws the question and the late answer is not spoken")
    func stopThinking() async throws {
        let gate = AsyncGate()
        let t = try Self(transport: FakeTransport { request in
            if request.url?.path == "/api/core/ask/stop" { return (204, Data()) }
            gate.wait()
            return (200, Data(FakeServer.answeredBody.utf8))
        })
        await t.askAloud("q")
        #expect(await waitUntil { t.loop.state == .thinking })
        t.loop.stop()
        #expect(t.loop.state == .idle)
        #expect(t.ask.entries.map(\.state) == [.stopped])
        gate.open()
        #expect(await waitUntil { t.ask.entries.first?.state != .stopped })
        #expect(t.synthesizer.spoken.isEmpty)
        #expect(t.loop.state == .idle)
    }

    @Test("stop while speaking silences the answer and stays stopped")
    func stopSpeaking() async throws {
        let t = try Self()
        await t.askAloud("q")
        #expect(await waitUntil { t.loop.state == .speaking })
        t.loop.stop()
        #expect(!t.synthesizer.isSpeaking)
        #expect(t.loop.state == .idle)
        t.synthesizer.finishSpeaking()
        t.recognizer.hear("ignored")
        #expect(t.loop.state == .idle)
        #expect(t.recognizer.startCount == 2)
    }

    @Test("cancelling the question from the thread returns the loop to listening")
    func cancelFromThread() async throws {
        let gate = AsyncGate()
        let t = try Self(transport: FakeTransport { request in
            if request.url?.path == "/api/core/ask/stop" { return (204, Data()) }
            gate.wait()
            return (200, Data(FakeServer.answeredBody.utf8))
        })
        await t.askAloud("q")
        #expect(await waitUntil { t.loop.state == .thinking })
        t.ask.cancel()
        gate.open()
        #expect(await waitUntil { t.loop.state == .listening(heard: "") })
        #expect(t.synthesizer.spoken.isEmpty)
    }

    @Test("the talk button toggles: start when idle, stop otherwise")
    func toggle() async throws {
        let t = try Self()
        await t.loop.toggle()
        #expect(t.loop.state == .listening(heard: ""))
        await t.loop.toggle()
        #expect(t.loop.state == .idle)
    }

    @Test("nothing said for the idle time stops the loop and releases the microphone")
    func idleTimeout() async throws {
        let t = try Self(idle: .milliseconds(30))
        await t.loop.start()
        #expect(await waitUntil { t.loop.state == .idle })
        #expect(t.recognizer.releaseCount == 1)
    }

    @Test("words heard keep the idle timeout from stopping the loop")
    func idleTimeoutNotAfterSpeech() async throws {
        let t = try Self(silence: .seconds(30), idle: .milliseconds(30))
        await t.askAloud("hello")
        try await Task.sleep(for: .milliseconds(120))
        #expect(t.loop.state == .listening(heard: "hello"))
    }

    // MARK: Recognition problems

    @Test("the recogniser giving up on silence is restarted, not an error")
    func noSpeechRestarts() async throws {
        let t = try Self()
        await t.loop.start()
        t.recognizer.emit(.noSpeech)
        #expect(t.loop.state == .listening(heard: ""))
        #expect(t.recognizer.startCount == 2)
        #expect(t.loop.notice == nil)
    }

    @Test("words that end without a question are dropped and the idle timeout runs again")
    func emptyUtteranceRearmsIdle() async throws {
        let t = try Self(silence: .seconds(30), idle: .milliseconds(30))
        await t.askAloud("um")
        t.recognizer.emit(.noSpeech)
        #expect(t.loop.state == .listening(heard: ""))
        #expect(await waitUntil { t.loop.state == .idle })
        #expect(t.server.askQuestions.isEmpty)
    }

    @Test("a recognition failure stops the loop with a notice")
    func recognitionFailure() async throws {
        let t = try Self()
        await t.loop.start()
        t.recognizer.emit(.failed(.interrupted))
        #expect(t.loop.state == .idle)
        #expect(t.loop.notice == .interrupted)
        #expect(!t.recognizer.isRunning)
    }

    @Test("a question over the limit is refused with a notice and never sent")
    func tooLong() async throws {
        let t = try Self()
        await t.askAloud(String(repeating: "a", count: AskModel.maxQuestionLength + 1))
        #expect(await waitUntil { t.loop.state == .idle })
        #expect(t.loop.notice == .questionTooLong)
        #expect(t.server.askQuestions.isEmpty)
    }

    // MARK: Permission

    @Test("denied microphone or speech permission leaves the loop idle with a notice that opens Settings",
          arguments: [VoiceNotice.microphoneDenied, .speechDenied])
    func denied(notice: VoiceNotice) async throws {
        let t = try Self()
        t.recognizer.permission = notice
        await t.loop.start()
        #expect(t.loop.state == .idle)
        #expect(t.loop.notice == notice)
        #expect(notice.canOpenSettings)
        #expect(t.recognizer.startCount == 0)
    }

    @Test("a restriction or a missing on-device model is a notice with no Settings link",
          arguments: [VoiceNotice.speechRestricted, .onDeviceUnavailable])
    func unavailable(notice: VoiceNotice) async throws {
        let t = try Self()
        t.recognizer.permission = notice
        await t.loop.start()
        #expect(t.loop.state == .idle)
        #expect(t.loop.notice == notice)
        #expect(!notice.canOpenSettings)
    }

    @Test("tapping Talk again after granting permission clears the notice")
    func noticeClears() async throws {
        let t = try Self()
        t.recognizer.permission = .microphoneDenied
        await t.loop.start()
        t.recognizer.permission = nil
        await t.loop.start()
        #expect(t.loop.notice == nil)
        #expect(t.loop.state == .listening(heard: ""))
    }

    @Test("stopping while the permission prompt is up does not start listening afterwards")
    func stopDuringPrompt() async throws {
        let t = try Self()
        t.recognizer.holdPermission = true
        let starting = Task { await t.loop.start() }
        #expect(await waitUntil { t.loop.state == .listening(heard: "") })
        t.loop.stop()
        t.recognizer.releasePermissionPrompt()
        await starting.value
        #expect(t.loop.state == .idle)
        #expect(t.recognizer.startCount == 0)
    }

    // MARK: Voice never approves

    @Test("a question that was heard says so, also when it is asked again, and a typed one does not")
    func spokenFlag() async throws {
        let t = try Self()
        t.server.configure(reachable: false)
        await t.askAloud("Move lunch to one")
        #expect(await waitUntil { t.loop.state == .speaking })
        t.loop.stop()
        t.server.configure(reachable: true)
        t.ask.retry(try #require(t.ask.entries.first?.id))
        #expect(await waitUntil { !t.ask.isPending })
        t.ask.draft = "Move lunch to one"
        t.ask.send()
        #expect(await waitUntil { !t.ask.isPending })
        #expect(t.server.spokenFlags == [true, nil])
    }

    @Test("spoken approval words are only a question: the one request is Ask, nothing reaches the gate")
    func voiceCannotApprove() async throws {
        let t = try Self()
        await t.askAloud("Approve it. Yes, send it now.")
        #expect(await waitUntil { t.loop.state == .speaking })
        let paths = t.server.transport.requests.compactMap { $0.url?.path }
        #expect(paths == ["/api/core/ask"])
        #expect(t.server.askQuestions == ["Approve it. Yes, send it now."])
    }
}
