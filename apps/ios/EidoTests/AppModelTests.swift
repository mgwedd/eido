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

    private func appModel(transport: FakeTransport? = nil) -> AppModel {
        let forgotten = forgotten
        return AppModel(dependencies: AppDependencies(
            transport: transport ?? server.transport, signer: signer, store: store, now: { [server] in server.now },
            forgetSession: { _ in
                forgotten.increment()
                return ["Cookie": "eido_gate_session=\(forgotten.value)"]
            },
            makeRecognizer: { [recognizer] in recognizer }, makeSynthesizer: { [synthesizer] in synthesizer }))
    }

    // MARK: Enrolment

    @Test("a fresh install starts at the first screen")
    func freshInstall() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        #expect(model.phase == .enrolment)
        #expect(EnrolmentView.opening(model).isEmpty)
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

    @Test("moving to another Mac ends the session and the alerts on the one before, without waiting for it")
    func movesToAnotherMac() async throws {
        let t = try Self(); let model = t.appModel()
        let before = try #require(ServerOrigin(parsing: "https://before.example.invalid:8443"))
        t.store.origin = before
        let slow = AsyncGate()
        t.server.hold("/api/gate/push/apns/remove", until: slow)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.phase == .recoveryKey("RK-TEST-0001"))
        let left = { t.server.transport.requests.filter { $0.url?.host == before.host } }
        // Still unanswered, so enrolment did not wait for it.
        #expect(await waitUntil { left().map { $0.url?.path } == ["/api/gate/push/apns/remove"] })
        slow.open()
        #expect(await waitUntil { left().count == 2 })
        #expect(left().map { $0.url?.path } == ["/api/gate/push/apns/remove", "/api/gate/auth/logout"])
        #expect(left().allSatisfy { $0.value(forHTTPHeaderField: "Cookie") == "eido_gate_session=1" })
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

    // MARK: A lost answer

    private static let code = "ABCD-EFGH-JKLM-NPQR"
    private static let address = "eido.example.invalid:8443"

    @Test("a lost answer to a first enrolment is settled by signing in, and the lost recovery key is told", arguments: [
        FakeServer.SetupLoss.noAnswer, .badGateway, .unreadable,
    ])
    func enrolmentAnswerLost(loss: FakeServer.SetupLoss) async throws {
        let t = try Self(); let model = t.appModel()
        t.server.loseSetup(loss)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(t.server.violations.isEmpty)
        #expect(t.server.verifiedTypes == ["eido.device.create", "eido.device.login"])
        #expect(model.phase == .recoveryKey(nil))
        #expect(t.signer.hasKey())
        #expect(t.store.isEnrolled)
        #expect(t.store.unsettled == nil)
        model.recoveryKeySaved()
        #expect(model.session != nil)
    }

    @Test("a later device whose answer was lost goes straight in: it brought no recovery key")
    func laterDeviceAnswerLost() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.configure(recoveryKey: .some(nil), otherKeys: 1)
        t.server.loseSetup(.noAnswer)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.session != nil)
        #expect(t.store.isEnrolled)
    }

    @Test("a key is deleted once the login with it is refused and the gate says that no device is set up")
    func enrolmentNeverArrived() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        t.server.loseSetup(.neverArrived)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.phase == .enrolment)
        #expect(model.enrolmentFailure == .notSetUp)
        #expect(model.unsettled == nil)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.unsettled == nil)
    }

    @Test("while the Mac can't be reached the key stays, also over a relaunch, and checking again needs no new code")
    func enrolmentUnsettled() async throws {
        let t = try Self(); let first = t.appModel()
        await first.start()
        t.server.loseSetup(.thenOffline)
        await first.enrol(server: Self.address, code: Self.code)
        #expect(first.enrolmentFailure == .unconfirmed)
        #expect(first.unsettled == .enrolment)
        #expect(t.signer.hasKey())
        #expect(!t.store.isEnrolled)

        let relaunched = t.appModel()
        await relaunched.start()
        #expect(relaunched.phase == .enrolment)
        #expect(relaunched.unsettled == .enrolment)
        #expect(relaunched.enrolmentFailure == .unconfirmed)
        #expect(EnrolmentView.opening(relaunched) == [.setup])
        t.server.configure(reachable: true)
        await relaunched.checkSetup()
        #expect(relaunched.phase == .recoveryKey(nil))
        #expect(t.store.isEnrolled)
        #expect(t.server.count("/api/gate/device/enroll") == 1)
    }

    @Test("turning Face ID away while the answer is unknown keeps the key")
    func unsettledFaceIDCancelled() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.loseSetup(.thenOffline)
        await model.enrol(server: Self.address, code: Self.code)
        t.server.configure(reachable: true)
        t.signer.failNextSign(with: .cancelled)
        await model.checkSetup()
        #expect(model.unsettled == .enrolment)
        #expect(t.signer.hasKey())
        await model.checkSetup()
        #expect(t.store.isEnrolled)
    }

    @Test("a refused login is no proof: the key stays, and checking again settles it")
    func unsettledLoginRefused() async throws {
        let t = try Self(); let model = t.appModel()
        t.server.configure(rejectLogin: true)
        t.server.loseSetup(.noAnswer)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.enrolmentFailure == .unconfirmed)
        #expect(model.unsettled == .enrolment)
        #expect(t.store.unsettled == .enrolment)
        #expect(t.signer.hasKey())
        await model.checkSetup()
        #expect(t.signer.hasKey())
        t.server.configure(rejectLogin: false)
        await model.checkSetup()
        #expect(model.phase == .recoveryKey(nil))
        #expect(t.store.isEnrolled)
    }

    @Test("a recovery that still waits proves that its key never arrived")
    func recoveryNeverArrived() async throws {
        let t = try Self(); let model = t.appModel()
        // Another device is set up, so that alone proves nothing.
        t.server.configure(registeredSPKI: .some(Data([1])))
        await model.startRecovery(server: Self.address, recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        t.server.loseSetup(.neverArrived)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .notSetUp)
        #expect(model.unsettled == nil)
        #expect(!t.signer.hasKey())
        #expect(model.recoveryWindow != nil)
    }

    @Test("a new code after a lost answer that brings no recovery key says that one may be lost", arguments: [false, true])
    func newCodeAfterLostAnswer(cancelsFirst: Bool) async throws {
        let t = try Self(); let model = t.appModel()
        t.server.loseSetup(.thenOffline)
        await model.enrol(server: Self.address, code: Self.code)
        // The first key is known to the gate, so the next one is not its first.
        t.server.configure(recoveryKey: .some(nil), reachable: true, otherKeys: 1)
        if cancelsFirst {
            t.signer.failNextSign(with: .cancelled)
            await model.enrol(server: Self.address, code: Self.code)
            #expect(model.enrolmentFailure == .cancelled)
            #expect(model.unsettled == nil)
        }
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.phase == .recoveryKey(nil))
        #expect(t.store.unsettled == nil)
        model.recoveryKeySaved()
        #expect(model.session != nil)
    }

    @Test("a lost answer to a recovery is settled the same way, and says that the new recovery key was lost")
    func recoveryAnswerLost() async throws {
        let t = try Self(); let model = t.appModel()
        await model.startRecovery(server: Self.address, recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        t.server.configure(otherKeys: 1)
        t.server.loseSetup(.noAnswer)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.phase == .recoveryKey(nil))
        #expect(model.recoveryWindow == nil)
        #expect(t.signer.hasKey())
        #expect(t.store.isEnrolled)
    }

    @Test("a recovery whose answer is unknown is not called cancelled when its window is gone")
    func recoveryUnsettled() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        await model.startRecovery(server: Self.address, recoveryKey: "RK-OLD-0001")
        t.server.advance(by: Self.day + 60)
        t.server.loseSetup(.thenOffline)
        await model.completeRecovery(recoveryKey: "RK-OLD-0001")
        #expect(model.recoveryNotice == .unconfirmed)
        t.server.configure(reachable: true)
        await model.refreshRecovery()
        #expect(model.recoveryNotice == .unconfirmed)
        await model.checkSetup()
        #expect(model.phase == .recoveryKey(nil))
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

    @Test("an enrolled device without a session unlocks with a signature no approval takes")
    func unlock() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == nil)
        await model.unlock()
        #expect(t.server.violations.isEmpty)
        #expect(t.server.verifiedTypes == ["eido.device.login"])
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

    @Test("an open session locks when its time is up, with no request and no tap")
    func locksAtItsEnd() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(1.5)))
        await model.start()
        #expect(model.session != nil)
        #expect(await waitUntil { model.phase == .locked })
        #expect(model.lockNotice == .sessionEnded)
        #expect(model.session == nil)
        #expect(t.server.transport.requests.count == 1)
    }

    @Test("coming back after the session's end locks at once, also when the Mac can't be reached")
    func locksOnReturn() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        t.server.configure(reachable: false)
        await model.refreshSession()
        #expect(model.session != nil)
        t.server.advance(by: 3601)
        await model.refreshSession()
        #expect(model.phase == .locked)
        #expect(model.session == nil)
    }

    @Test("the voice loop exists with the session; leaving the app or ending the session closes the microphone")
    func voiceFollowsSession() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let voice = try #require(model.voice)
        await voice.start()
        #expect(t.recognizer.isRunning)
        model.leftScreen()
        #expect(voice.state == .idle)
        #expect(!t.recognizer.isRunning)
        await voice.start()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(-60)))
        await model.refreshSession()
        #expect(voice.state == .idle)
        #expect(!t.recognizer.isRunning)
        #expect(model.voice == nil)
    }

    @Test("one refused login keeps the key: the gate refuses an old challenge in the same words")
    func refusedOnce() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(rejectLogin: true)
        await model.start()
        await model.unlock()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .failed)
        #expect(t.signer.hasKey())
        t.server.configure(rejectLogin: false)
        await model.unlock()
        #expect(model.session != nil)
        // The count starts again after a login that worked.
        await model.lockNow()
        t.server.configure(rejectLogin: true)
        await model.unlock()
        #expect(model.phase == .locked)
        #expect(t.signer.hasKey())
    }

    @Test("one refused login is enough when the gate says that no device is set up")
    func refusedAndUnknown() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        t.server.configure(registeredSPKI: .some(nil))
        await model.unlock()
        #expect(model.phase == .enrolment)
        #expect(model.loss == .revoked)
        #expect(EnrolmentView.lossMessage(model.loss) == "This iPhone was removed from eido. Set it up again with a new code from your Mac.")
        #expect(EnrolmentView.opening(model) == [.setup])
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.loss == .revoked)
        #expect(t.forgotten.value == 1)
    }

    @Test("a second refused login in a row keeps the key too, and offers to set this iPhone up again")
    func refusedTwice() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(rejectLogin: true)
        await model.start()
        await model.unlock()
        #expect(!model.isKeyRefused)
        model.setUpAgain()
        #expect(model.phase == .locked)
        await model.unlock()
        #expect(model.phase == .locked)
        #expect(model.isKeyRefused)
        #expect(t.signer.hasKey())
        #expect(t.store.isEnrolled)
        // Going there and back costs nothing.
        model.setUpAgain()
        #expect(model.phase == .enrolment)
        #expect(model.isReplacingKey)
        #expect(EnrolmentView.opening(model) == [.setup])
        #expect(t.signer.hasKey())
        #expect(t.store.isEnrolled)
        model.keepKey()
        #expect(model.phase == .locked)
        #expect(model.isKeyRefused)
        // An eido that was updated meanwhile takes the same key.
        t.server.configure(rejectLogin: false)
        await model.unlock()
        #expect(model.session != nil)
        #expect(!model.isKeyRefused)
    }

    @Test("a new code replaces a key that is refused, and a mistyped one does not")
    func replacesRefusedKey() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(rejectLogin: true, recoveryKey: .some(nil))
        await model.start()
        await model.unlock()
        await model.unlock()
        model.setUpAgain()
        let old = try t.signer.publicKey()
        await model.enrol(server: Self.address, code: "too short")
        #expect(try t.signer.publicKey() == old)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.session != nil)
        #expect(!model.isReplacingKey)
        #expect(try t.signer.publicKey() != old)
        #expect(t.store.isEnrolled)
    }

    @Test("when making the new key fails, the old one is gone and the next start is the setup screen")
    func replacingFails() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(rejectLogin: true)
        await model.start()
        await model.unlock()
        await model.unlock()
        model.setUpAgain()
        t.signer.failNextSign(with: .cancelled)
        await model.enrol(server: Self.address, code: Self.code)
        #expect(!model.isReplacingKey)
        let relaunched = t.appModel()
        await relaunched.start()
        #expect(relaunched.phase == .enrolment)
        #expect(relaunched.loss == nil)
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

    @Test("a removed iPhone forgets everything before the gate answers, and its push token goes with the old cookies")
    func forgetsBeforeTheGateAnswers() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        let system = FakePushSystem()
        let push = PushCoordinator(
            gate: { [weak model] in model?.gateClient() }, open: { _ in }, system: system, sessionRefused: {},
            isHeld: { false })
        model.signedOut = { gate, cookies in await push.signOut(from: gate, carrying: cookies) }
        await model.start()
        let removal = "/api/gate/push/apns/remove"
        let gate = AsyncGate()
        t.server.hold(removal, until: gate)
        let forgetting = Task { await model.forgetDevice() }
        #expect(await waitUntil { t.server.isHolding(removal) })
        #expect(model.phase == .enrolment)
        #expect(model.session == nil)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.origin == nil)
        #expect(t.forgotten.value == 1)
        #expect(system.unregistrations == 1)
        gate.open()
        await forgetting.value
        let request = try #require(t.server.transport.requests.last)
        #expect(request.url?.path == removal)
        #expect(request.httpBody.map { String(decoding: $0, as: UTF8.self) } == "{}")
        #expect(request.value(forHTTPHeaderField: "Cookie") == "eido_gate_session=1")
        #expect(!request.httpShouldHandleCookies)
    }

    // MARK: Coming back

    @Test("back from the background, a session is held and reads nothing until the gate says that it runs")
    func heldUntilConfirmed() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        let confirmed = Counter()
        model.sessionConfirmed = { confirmed.increment() }
        await model.start()
        let session = try #require(model.session)
        model.leftScreen()
        #expect(session.awaitsGate)
        t.server.configure(reachable: false)
        let returning = Task { await model.returned(askingEvery: .milliseconds(5)) }
        // It asks again by itself.
        #expect(await waitUntil { t.server.count("/api/gate/passkey/status") >= 3 })
        session.changed()
        #expect(session.awaitsGate)
        #expect(session.revision == 0)
        #expect(confirmed.value == 0)
        t.server.configure(reachable: true)
        await returning.value
        #expect(model.session === session)
        #expect(!session.awaitsGate)
        #expect(session.revision == 1)
        #expect(confirmed.value == 1)
    }

    @Test("back from the background after the session ended or this iPhone was removed, nothing shows again")
    func heldSessionEnded() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        let confirmed = Counter()
        model.sessionConfirmed = { confirmed.increment() }
        await model.start()
        let session = try #require(model.session)
        model.leftScreen()
        t.server.configure(sessionEndsAt: .some(nil))
        await model.returned()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .sessionEnded)
        #expect(model.session == nil)
        #expect(session.revision == 0)
        #expect(confirmed.value == 0)
    }

    @Test("an answer from before the app left the screen does not show a held session")
    func answerFromBefore() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/passkey/status", until: gate)
        let asking = Task { await model.refreshSession() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/passkey/status") })
        model.leftScreen()
        gate.open()
        #expect(await asking.value == false)
        #expect(model.session?.awaitsGate == true)
    }

    @Test("an answer that comes while the app is off the screen does not show a held session")
    func answerWhileAway() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        model.leftScreen()
        // Asked in the background, as an alert or a request that was turned away does.
        #expect(await model.refreshSession() == false)
        #expect(model.session?.awaitsGate == true)
        await model.returned()
        #expect(model.session?.awaitsGate == false)
    }

    @Test("a session that a login opens while the app is off the screen is held until the gate says that it runs")
    func loginWhileAway() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/auth/login", until: gate)
        let unlocking = Task { await model.unlock() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/auth/login") })
        model.leftScreen()
        gate.open()
        await unlocking.value
        let session = try #require(model.session)
        #expect(session.awaitsGate)
        await model.returned()
        #expect(model.session === session)
        #expect(!session.awaitsGate)
    }

    @Test("a recovery key that is put away after the app was in the background opens no session that ended meanwhile")
    func savedAfterReturn() async throws {
        let t = try Self(); let model = t.appModel()
        await model.start()
        await model.enrol(server: Self.address, code: Self.code)
        #expect(model.phase == .recoveryKey("RK-TEST-0001"))
        model.leftScreen()
        await model.returned()
        #expect(model.phase == .recoveryKey("RK-TEST-0001"))
        t.server.configure(sessionEndsAt: .some(nil))
        model.recoveryKeySaved()
        #expect(model.session == nil)
        #expect(await waitUntil { model.phase == .locked })
        #expect(model.session == nil)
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
        let logout = try #require(t.server.transport.requests.last)
        #expect(logout.url?.path == "/api/gate/auth/logout")
        // The cookies are gone by then, so it carries them, and its answer can touch no newer ones.
        #expect(logout.value(forHTTPHeaderField: "Cookie") == "eido_gate_session=1")
        #expect(!logout.httpShouldHandleCookies)
        #expect(t.forgotten.value == 1)
        #expect(t.signer.hasKey())
    }

    @Test("after the owner locked, only Face ID opens the app, whatever session the gate still has")
    func lockHolds() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        // Offline, so the gate never hears of the lock and its session goes on.
        t.server.configure(reachable: false)
        await model.lockNow()
        t.server.configure(reachable: true)
        await model.refreshSession()
        #expect(model.phase == .locked)
        #expect(model.lockNotice == nil)

        let relaunched = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await relaunched.start()
        #expect(relaunched.phase == .locked)
        #expect(t.signer.signCount == 0)
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await relaunched.unlock()
        #expect(relaunched.session != nil)
        #expect(t.signer.signCount == 1)
        // Face ID opened it, so the next launch goes straight in again.
        let later = t.appModel()
        await later.start()
        #expect(later.session != nil)
        #expect(t.signer.signCount == 1)
    }

    @Test("a status answer from before the lock does not open the app again")
    func lateStatus() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/passkey/status", until: gate)
        let asking = Task { await model.refreshSession() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/passkey/status") })
        await model.lockNow()
        gate.open()
        _ = await asking.value
        #expect(model.phase == .locked)
        #expect(model.session == nil)
    }

    @Test("a status answer from before a login does not lock the app that the login opened")
    func lateStatusAfterLogin() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/passkey/status", until: gate)
        let asking = Task { await model.refreshSession() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/passkey/status") })
        await model.unlock()
        gate.open()
        _ = await asking.value
        #expect(model.session != nil)
    }

    @Test("a login that comes through after the owner locked is dropped, and its session ended")
    func lateLogin() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/auth/login", until: gate)
        let unlocking = Task { await model.unlock() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/auth/login") })
        // The gate's session is there already, so coming back to the app opens it.
        await model.refreshSession()
        #expect(model.session != nil)
        await model.lockNow()
        gate.open()
        await unlocking.value
        #expect(model.phase == .locked)
        #expect(t.forgotten.value == 2)
        #expect(t.server.count("/api/gate/auth/logout") == 2)
    }

    @Test("the cookies go before the gate answers the lock, so a late answer can't take those of a new login")
    func lateLogout() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        await model.start()
        let gate = AsyncGate()
        t.server.hold("/api/gate/auth/logout", until: gate)
        let locking = Task { await model.lockNow() }
        #expect(await waitUntil { t.server.isHolding("/api/gate/auth/logout") })
        #expect(t.forgotten.value == 1)
        await model.unlock()
        #expect(model.session != nil)
        gate.open()
        await locking.value
        #expect(t.forgotten.value == 1)
        #expect(model.session != nil)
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
        t.store.outside = ["anthropic": true]
        await model.start()
        #expect(model.session?.outside.agreed == ["anthropic"])
        model.session?.outside.say(false, about: "openai")
        #expect(t.store.outside == ["anthropic": true, "openai": false])
        await model.forgetDevice()
        #expect(model.phase == .enrolment)
        #expect(model.loss == nil)
        #expect(!t.signer.hasKey())
        #expect(!t.store.isEnrolled)
        #expect(t.store.origin == nil)
        #expect(t.store.outside.isEmpty)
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

    // MARK: A start with a slow Mac

    private static let statusPath = "/api/gate/passkey/status"

    /// Starts `model` and returns while the Mac's first answer is held, with the lock screen there.
    private func startLate(_ model: AppModel, until gate: AsyncGate) async -> Task<Void, Never> {
        server.hold(Self.statusPath, until: gate)
        model.patience = .milliseconds(5)
        let starting = Task { await model.start() }
        #expect(await waitUntil { model.phase == .locked })
        #expect(model.lockNotice == .waiting)
        #expect(model.session == nil)
        return starting
    }

    @Test("a Mac that takes its time leaves the lock screen, and its answer still opens a session that runs")
    func slowStart() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        let gate = AsyncGate()
        let starting = await t.startLate(model, until: gate)
        gate.open()
        await starting.value
        #expect(model.session != nil)
        #expect(model.lockNotice == nil)
        #expect(t.signer.signCount == 0)
    }

    @Test("a late answer without a session is the ordinary lock screen, and no session that ended")
    func slowStartWithoutSession() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        let gate = AsyncGate()
        let starting = await t.startLate(model, until: gate)
        gate.open()
        await starting.value
        #expect(model.phase == .locked)
        #expect(model.lockNotice == nil)
    }

    @Test("when no answer comes at all, the lock screen says so")
    func slowStartOffline() async throws {
        let t = try Self(enrolled: true, hasKey: true)
        let gate = AsyncGate()
        let model = t.appModel(transport: FakeTransport { _ in
            gate.wait()
            throw URLError(.timedOut)
        })
        model.patience = .milliseconds(5)
        let starting = Task { await model.start() }
        #expect(await waitUntil { model.lockNotice == .waiting })
        gate.open()
        await starting.value
        #expect(model.phase == .locked)
        #expect(model.lockNotice == .offline)
    }

    @Test("the owner can unlock meanwhile, and the start's own answer then changes nothing")
    func unlocksDuringSlowStart() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        let gate = AsyncGate()
        let starting = await t.startLate(model, until: gate)
        await model.unlock()
        let session = try #require(model.session)
        gate.open()
        await starting.value
        #expect(model.session === session)
        #expect(t.signer.signCount == 1)
    }

    @Test("an answer to the start from before the app left the screen opens nothing until the gate says it again")
    func slowStartThenAway() async throws {
        let t = try Self(enrolled: true, hasKey: true); let model = t.appModel()
        t.server.configure(sessionEndsAt: .some(Date().addingTimeInterval(3600)))
        let gate = AsyncGate()
        let starting = await t.startLate(model, until: gate)
        model.leftScreen()
        gate.open()
        await starting.value
        #expect(model.phase == .locked)
        #expect(model.session == nil)
        await model.returned()
        #expect(model.session != nil)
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
