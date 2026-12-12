import Foundation
import Testing

@testable import Eido

@MainActor
struct AppModelTests {
    private let origin: ServerOrigin
    private let server: FakeServer
    private let signer: SoftwareSigner
    private let store: MemorySettings
    private let forgotten = Counter()
    private let clock = Date()
    private let recognizer = FakeRecognizer()
    private let synthesizer = FakeSynthesizer()

    private init(enrolled: Bool = false, hasKey: Bool = false, loss: EnrolmentLoss? = nil) throws {
        origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        server = FakeServer(origin: origin, now: clock)
        signer = SoftwareSigner(hasKey: hasKey)
        store = MemorySettings(origin: enrolled ? origin : nil, isEnrolled: enrolled, loss: loss)
        if enrolled, hasKey, let point = try? signer.publicKey(), let spki = WireFormat.spki(x963PublicKey: point) {
            server.configure(registeredSPKI: .some(spki))
        }
    }

    private func appModel() -> AppModel {
        let forgotten = forgotten
        return AppModel(dependencies: AppDependencies(
            transport: server.transport, signer: signer, store: store, now: { Date() },
            forgetSession: { _ in forgotten.increment() },
            makeRecognizer: { [recognizer] in recognizer }, makeSynthesizer: { [synthesizer] in synthesizer }))
    }

    // MARK: Enrolment

    @Test("a fresh install starts at enrolment")
    func freshInstall() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        #expect(model.phase == .enrolment)
    }

    @Test("enrolment signs a create ceremony the gate accepts, then shows the recovery key once")
    func enrolFirstDevice() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        await model.enrol(server: "eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(t.server.violations.isEmpty)
        #expect(t.server.verifiedTypes == ["eido.device.create"])
        #expect(t.signer.hasKey())
        #expect(t.signer.signCount == 1)
        #expect(model.phase == .recoveryKey("RK-TEST-0001"))
        #expect(t.store.isEnrolled)
        #expect(t.store.origin == t.origin)
        model.recoveryKeySaved()
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
        #expect(model.ask != nil)
    }

    @Test("a later device has no recovery key and goes straight in")
    func enrolLaterDevice() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.configure(recoveryKey: .some(nil))
        await model.enrol(server: "https://eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
    }

    @Test("a rejected code leaves the device unenrolled and its key removed")
    func codeRejected() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.configure(rejectEnrolment: true)
        await model.enrol(server: "eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(model.enrolmentFailure == .codeRejected)
        #expect(model.phase == .launching)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
    }

    @Test("the code and the server address are checked before any request")
    func inputChecks() async throws {
        let t = try Self(); let model = t.appModel()
        await model.enrol(server: "http://eido.example.invalid", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(model.enrolmentFailure == .invalidServer)
        await model.enrol(server: "eido.example.invalid", code: "short")
        #expect(model.enrolmentFailure == .invalidCode)
        #expect(t.server.transport.requests.isEmpty)
    }

    @Test("an unreachable Mac is the offline failure")
    func enrolOffline() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.configure(reachable: false)
        await model.enrol(server: "eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(model.enrolmentFailure == .offline)
    }

    @Test("a device without a Secure Enclave says so and stores nothing")
    func noSecureEnclave() async throws {
        let t = try Self(); let model = t.appModel()
        t.signer.failCreate(with: .secureEnclaveUnavailable)
        await model.enrol(server: "eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(model.enrolmentFailure == .secureEnclaveUnavailable)
        #expect(!t.store.isEnrolled)
        #expect(!t.signer.hasKey())
    }

    @Test("cancelling Face ID during enrolment removes the key it made")
    func enrolCancelled() async throws {
        let t = try Self(); let model = t.appModel()
        t.signer.failNextSign(with: .cancelled)
        await model.enrol(server: "eido.example.invalid:8443", code: "ABCD-EFGH-JKLM-NPQR")
        #expect(model.enrolmentFailure == .cancelled)
        #expect(!t.signer.hasKey())
    }

    // MARK: Launch and unlock

    @Test("an enrolled device without a session unlocks with a signed get ceremony")
    func unlock() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == nil)
        await model.unlock()
        #expect(t.server.violations.isEmpty)
        #expect(t.server.verifiedTypes == ["eido.device.get"])
        #expect(t.signer.signCount == 1)
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
        #expect(model.ask != nil)
    }

    @Test("a session that still holds skips Face ID")
    func validSession() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
        #expect(t.signer.signCount == 0)
    }

    @Test("an expired session returns to the unlock screen with the stated copy, and drops the thread")
    func sessionEnds() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        #expect(model.ask != nil)
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(-60)))
        await model.refreshSession()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .sessionEnded)
        #expect(UnlockView.message(model.lockNotice) == "Your session ended. Unlock to continue.")
        #expect(model.ask == nil)
    }

    @Test("the voice loop exists with the session; leaving the app or ending the session closes the microphone")
    func voiceFollowsSession() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let voice = try #require(model.voice)
        await voice.start()
        #expect(t.recognizer.isRunning)
        model.pauseVoice()
        #expect(voice.state == .idle)
        #expect(!t.recognizer.isRunning)
        await voice.start()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(-60)))
        await model.refreshSession()
        #expect(voice.state == .idle)
        #expect(!t.recognizer.isRunning)
        #expect(model.voice == nil)
    }

    @Test("a refused login means the device was revoked: back to enrolment with the stated copy")
    func revokedAtLogin() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(rejectLogin: true)
        await model.start()
        await model.unlock()
        #expect(model.phase == .enrolment)
        #expect(model.loss == .revoked)
        #expect(EnrolmentView.lossMessage(model.loss) == "This device was revoked. Re-enrol it from the Mac.")
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.loss == .revoked)
        #expect(t.forgotten.value == 1)
    }

    @Test("the gate reporting a revoked device with none enrolled goes back to enrolment")
    func revokedAtStatus() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(revoked: true, registeredSPKI: .some(nil))
        await model.start()
        #expect(model.phase == .enrolment)
        #expect(model.loss == .revoked)
    }

    @Test("a lost key (Face ID changed) goes back to enrolment with its own copy, and survives a relaunch")
    func keyLost() async throws {
        let t = try Self(enrolled: true, hasKey: false); let model = t.appModel()
        await model.start()
        #expect(model.phase == .enrolment)
        #expect(model.loss == .keyLost)
        #expect(EnrolmentView.lossMessage(.keyLost)?.hasPrefix("Face ID changed on this iPhone") == true)
        let relaunched = t.appModel()
        #expect(relaunched.loss == .keyLost)
    }

    @Test("signing out removes this device's push token through the gate before the session cookie is dropped")
    func signOutRemovesPushTokenFirst() async throws {
        let t = try Self(enrolled: true, hasKey: false)
        let transport = t.server.transport
        let removalPath = "/api/gate/push/apns/remove"
        let forgotAfterRemoval = Counter()
        let model = AppModel(dependencies: AppDependencies(
            transport: transport, signer: t.signer, store: t.store, now: { Date() },
            forgetSession: { _ in
                if transport.requests.contains(where: { $0.url?.path == removalPath }) { forgotAfterRemoval.increment() }
            },
            makeRecognizer: { [recognizer = t.recognizer] in recognizer },
            makeSynthesizer: { [synthesizer = t.synthesizer] in synthesizer }))
        let push = PushCoordinator(
            gate: { [weak model] in model?.gateClient() }, origin: { [weak model] in model?.origin },
            system: FakePushSystem(), sessionRefused: {})
        model.signingOut = { await push.signOut() }
        await model.start()
        #expect(model.loss == .keyLost)
        let removals = transport.requests.filter { $0.url?.path == removalPath }
        #expect(removals.map { $0.httpBody.map { String(decoding: $0, as: UTF8.self) } } == ["{}"])
        #expect(forgotAfterRemoval.value == 1)
    }

    @Test("cancelling or failing Face ID at unlock keeps the lock screen with a notice")
    func faceIDNotices() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        t.signer.failNextSign(with: .cancelled)
        await model.unlock()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .cancelled)
        t.signer.failNextSign(with: .biometryFailed)
        await model.unlock()
        #expect(model.lockNotice == .biometryFailed)
        #expect(t.server.verifiedTypes.isEmpty)
        await model.unlock()
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
        #expect(model.lockNotice == nil)
    }

    @Test("launching offline shows the lock screen with the offline notice, not a blank screen")
    func offlineLaunch() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(reachable: false)
        await model.start()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .offline)
        #expect(t.store.isEnrolled)
    }

    // MARK: Ask end to end

    @Test("a signed-in session asks core and receives the answer with its citations")
    func askEndToEnd() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let ask = try #require(model.ask)
        ask.draft = "When is the invoice due?"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        guard case .answered(let answer) = ask.entries.first?.state else {
            Issue.record("expected an answer")
            return
        }
        #expect(answer.coverage.label == "Searched 120, matched 4, read 2 in full")
        #expect(AskPresentation.parts(of: answer).map(\.tag) == [nil, "M1", nil])
    }

    @Test("core refusing a request after the session ended sends the app to the unlock screen")
    func askAfterSessionLoss() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let ask = try #require(model.ask)
        t.server.configure(
            sessionEndsAt: .some(nil), askStatus: 401, askBody: #"{"error":{"code":"unauthorized","message":"x"}}"#)
        ask.draft = "q"
        ask.send()
        #expect(await waitUntil { model.phase == .locked })
        #expect(model.lockNotice == .sessionEnded)
        #expect(model.ask == nil)
    }
}
