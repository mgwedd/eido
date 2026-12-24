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
            transport: server.transport, signer: signer, store: store, now: { [server] in server.now },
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

    // MARK: Recovery

    private static let day: TimeInterval = 86_400

    @Test("recovery starts from the enrolment screen with the recovery key and shows the pending window")
    func recoveryStart() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: " RK-OLD-0001 ")
        let window = try #require(model.recoveryWindow)
        #expect(t.server.recoveryPending)
        #expect(window.maturesAt.timeIntervalSince(window.startedAt) == Self.day)
        #expect(window.expiresAt.timeIntervalSince(window.maturesAt) == Self.day)
        #expect(window.stage(at: t.server.now) == .waiting)
        #expect(model.recoveryNotice == nil)
        #expect(model.phase == .enrolment)
        #expect(!t.signer.hasKey())
        #expect(t.store.origin == nil)
    }

    @Test("a wrong recovery key is the gate's generic refusal and starts nothing")
    func recoveryStartRefused() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-WRONG-0001")
        #expect(model.recoveryNotice == .refused)
        #expect(model.recoveryWindow == nil)
        #expect(!t.server.recoveryPending)
    }

    @Test("the address and the key are checked before any request")
    func recoveryInputChecks() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "http://eido.example.invalid", recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .invalidServer)
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "   ")
        #expect(model.recoveryNotice == .invalidKey)
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: String(repeating: "A", count: 65))
        #expect(model.recoveryNotice == .invalidKey)
        #expect(!t.server.recoveryPending)
    }

    @Test("a recovery already pending on the gate is picked up, not restarted")
    func recoveryPickedUp() async throws {
        let t = try Self()
        let first = t.appModel()
        await first.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        let started = try #require(first.recoveryWindow)
        t.server.advance(by: 3600)
        let relaunched = t.appModel()
        await relaunched.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        #expect(relaunched.recoveryWindow == started)
        #expect(relaunched.recoveryNotice == nil)
    }

    @Test("while pending, completing is refused before any key is made")
    func recoveryPending() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day - 60)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .notReady)
        #expect(!t.signer.hasKey())
        #expect(t.signer.signCount == 0)
        #expect(t.server.recoveryPending)
        #expect(model.phase == .launching)
    }

    @Test("a recovery cancelled on another device ends on this screen")
    func recoveryCancelledElsewhere() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.cancelRecovery()
        await model.refreshRecovery()
        #expect(model.recoveryWindow == nil)
        #expect(model.recoveryNotice == .ended)
        #expect(RecoveryView.message(model.recoveryNotice)
            == "This recovery is no longer pending. It was cancelled from another device, or it lapsed.")
    }

    @Test("a completion the gate refuses after a cancel removes the new key and ends the window")
    func recoveryCancelledBeforeComplete() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        t.server.cancelRecovery()
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryWindow == nil)
        #expect(model.recoveryNotice == .refused)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
    }

    @Test("after the delay, recovery enrols a new device key, shows the replacement recovery key, then opens")
    func recoveryComplete() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(t.server.violations.isEmpty)
        #expect(t.server.verifiedTypes == ["eido.device.create"])
        #expect(t.signer.hasKey())
        #expect(t.signer.signCount == 1)
        #expect(!t.server.recoveryPending)
        #expect(t.server.activeRecoveryKey == "RK-TEST-0002")
        #expect(model.phase == .recoveryKey("RK-TEST-0002"))
        #expect(model.recoveryWindow == nil)
        #expect(t.store.isEnrolled)
        #expect(t.store.origin == t.origin)
        model.recoveryKeySaved()
        guard case .ready = model.phase else {
            Issue.record("expected ready, got \(model.phase)")
            return
        }
        // The recovered key signs in like an enrolled one.
        await model.unlock()
        #expect(t.server.violations.isEmpty)
    }

    @Test("a lapsed recovery cannot complete")
    func recoveryLapsed() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.advance(by: 2 * Self.day + 60)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .notReady)
        await model.refreshRecovery()
        #expect(model.recoveryWindow == nil)
        #expect(model.recoveryNotice == .ended)
    }

    @Test("cancelling Face ID during recovery removes the key it made and keeps the recovery pending")
    func recoveryFaceIDCancelled() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: "eido.example.invalid:8443", recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        t.signer.failNextSign(with: .cancelled)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .cancelled)
        #expect(!t.signer.hasKey())
        #expect(t.server.recoveryPending)
        #expect(model.recoveryWindow != nil)
        #expect(!t.store.isEnrolled)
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
            gate: { [weak model] in model?.gateClient() }, open: { _ in },
            system: FakePushSystem(), sessionRefused: {})
        model.signingOut = { await push.signOut() }
        await model.start()
        #expect(model.loss == .keyLost)
        let removals = transport.requests.filter { $0.url?.path == removalPath }
        #expect(removals.map { $0.httpBody.map { String(decoding: $0, as: UTF8.self) } } == ["{}"])
        #expect(forgotAfterRemoval.value == 1)
    }

    @Test("locking ends the gate's session, drops everything read, and forgets the cookies")
    func locksNow() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        #expect(model.session != nil)
        await model.lockNow()
        #expect(model.phase == .locked)
        #expect(model.session == nil)
        #expect(t.server.transport.requests.last?.url?.path == "/api/gate/auth/logout")
        #expect(t.forgotten.value == 1)
        #expect(t.signer.hasKey())
    }

    @Test("locking works when the Mac can't be reached")
    func locksOffline() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        t.server.configure(reachable: false)
        await model.lockNow()
        #expect(model.phase == .locked)
        #expect(t.forgotten.value == 1)
    }

    @Test("taking this iPhone off eido forgets its key, its session and the address")
    func forgetsDevice() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        await model.forgetDevice()
        #expect(model.phase == .enrolment)
        #expect(model.loss == nil)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.origin == nil)
        #expect(model.session == nil)
    }

    @Test("the demo opens a session that never touches the gate, the device key or what is stored")
    func demo() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        model.openDemo()
        let session = try #require(model.session)
        #expect(session.isDemo)
        #expect(session.origin.host.hasSuffix(".invalid"))
        await session.waiting.refresh()
        #expect(session.waiting.hasLoaded)
        // What the app does on its own while it is open: come back to the front, and lock.
        await model.refreshSession()
        #expect(model.session === session)
        await model.lockNow()
        #expect(model.phase == .enrolment)
        #expect(model.session == nil)
        #expect(t.server.transport.requests.isEmpty)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.origin == nil)
    }

    @Test("the demo opens only from the setup screen")
    func demoOnlyFromSetup() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        #expect(model.phase == .locked)
        model.openDemo()
        #expect(model.phase == .locked)
        #expect(model.session == nil)
    }

    @Test("the chosen look is kept for the next launch")
    func appearanceIsKept() throws {
        let t = try Self()
        t.appModel().appearance = .light
        #expect(t.appModel().appearance == .light)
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
