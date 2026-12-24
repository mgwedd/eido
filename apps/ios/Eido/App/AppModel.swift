import Foundation
import Observation

enum Phase: Equatable {
    case launching
    case enrolment
    /// Shown once, after the gate's first enrolment or a recovery. Held in memory only. Nil: the gate
    /// made one, and it was lost on the way here.
    case recoveryKey(String?)
    case locked
    case ready(until: Date)
}

enum EnrolmentFailure: Equatable {
    case invalidServer
    case invalidCode
    case codeRejected
    case offline
    case secureEnclaveUnavailable
    case cancelled
    case biometryFailed
    /// No clear answer came back after the key was sent, so the gate may have taken it.
    case unconfirmed
    /// The answer was lost, and a login with the key showed that the gate does not know it.
    case notSetUp
    case failed
}

/// A pending recovery, parsed. It can complete from `maturesAt` until `expiresAt`.
struct RecoveryWindow: Equatable, Sendable {
    let startedAt: Date
    let maturesAt: Date
    let expiresAt: Date

    enum Stage: Equatable { case waiting, ready, expired }

    init?(_ body: RecoveryWindowBody) {
        guard let started = ISODate.parse(body.startedAt),
              let matures = ISODate.parse(body.maturesAt),
              let expires = ISODate.parse(body.expiresAt)
        else { return nil }
        startedAt = started
        maturesAt = matures
        expiresAt = expires
    }

    func stage(at now: Date) -> Stage {
        if now < maturesAt { return .waiting }
        if now < expiresAt { return .ready }
        return .expired
    }
}

enum RecoveryNotice: Equatable {
    case invalidServer
    case invalidKey
    /// The gate's one generic refusal: a wrong, used or replaced key, too early or too late.
    case refused
    /// The window known to this screen is gone: cancelled from another device, or it lapsed.
    case ended
    case notReady
    case offline
    case secureEnclaveUnavailable
    case cancelled
    case biometryFailed
    /// As in `EnrolmentFailure`.
    case unconfirmed
    case notSetUp
    case failed
}

enum LockNotice: Equatable {
    case sessionEnded
    case cancelled
    case biometryFailed
    case offline
    case failed
}

struct AppDependencies: Sendable {
    let transport: any HTTPTransport
    let signer: any DeviceSigner
    let store: any SettingsStore
    let now: @Sendable () -> Date
    /// Drops the gate's cookies for an origin, so an old session cannot outlive its enrolment. Returns
    /// them as the header that sends them, for telling the gate to end that session; empty when there
    /// were none.
    let forgetSession: @Sendable (ServerOrigin) -> [String: String]
    /// Make the speech parts of a voice loop. Tests pass fakes; the app passes the device's.
    let makeRecognizer: @MainActor @Sendable () -> any SpeechRecognizing
    let makeSynthesizer: @MainActor @Sendable () -> any SpeechSynthesizing

    static func live() -> AppDependencies {
        AppDependencies(
            transport: URLSessionTransport(),
            signer: SecureEnclaveSigner(),
            store: UserDefaultsSettings(),
            now: { Date() },
            forgetSession: { origin in
                let storage = HTTPCookieStorage.shared
                guard let url = origin.url("/api/gate"), let cookies = storage.cookies(for: url), !cookies.isEmpty
                else { return [:] }
                for cookie in cookies { storage.deleteCookie(cookie) }
                return HTTPCookie.requestHeaderFields(with: cookies)
            },
            makeRecognizer: { DeviceSpeechRecognizer() },
            makeSynthesizer: { DeviceSpeechSynthesizer() }
        )
    }
}

/// The app's state machine: enrolment, unlock with Face ID, and an open session. It decides which
/// screen shows and holds the session while it is open.
@MainActor
@Observable
final class AppModel {
    private(set) var phase: Phase = .launching
    private(set) var origin: ServerOrigin?
    private(set) var loss: EnrolmentLoss?
    private(set) var enrolmentFailure: EnrolmentFailure?
    private(set) var lockNotice: LockNotice?
    /// The pending recovery this screen started or found, and where it is.
    private(set) var recoveryWindow: RecoveryWindow?
    private(set) var recoveryOrigin: ServerOrigin?
    private(set) var recoveryNotice: RecoveryNotice?
    /// The gate may have taken this iPhone's key, and `checkSetup` finds out.
    private(set) var unsettled: UnsettledSetup?
    private(set) var isBusy = false
    /// Present only while a session is open: everything read from the Mac leaves memory with it.
    private(set) var session: Session?

    var ask: AskModel? { session?.ask }
    var voice: VoiceLoop? { session?.voice }
    var isDemo: Bool { session?.isDemo ?? false }

    /// Light, dark or as the iPhone is set. Kept across launches.
    var appearance: Appearance {
        didSet { dependencies.store.appearance = appearance }
    }

    /// Runs as the device signs out, before its session cookies are dropped: push removes this
    /// device's token from the gate with it.
    var signingOut: (() async -> Void)?

    private let dependencies: AppDependencies
    /// Goes up when the owner locks the app, signs in or takes this iPhone off, so an answer the gate
    /// gave before that opens and closes nothing.
    private var turn = 0
    /// How many logins in a row the gate refused.
    private var refusals = 0
    /// Waits for the open session to end.
    private var ending: Task<Void, Never>?

    init(dependencies: AppDependencies) {
        self.dependencies = dependencies
        origin = dependencies.store.origin
        loss = dependencies.store.loss
        appearance = dependencies.store.appearance
    }

    // MARK: Launch and session

    /// Decides the first screen: enrolment, unlock, or straight in when the session still holds.
    func start() async {
        let store = dependencies.store
        guard store.isEnrolled, let origin = store.origin else {
            if let setup = store.unsettled, store.origin != nil, dependencies.signer.hasKey() {
                unsettled = setup
                enrolmentFailure = .unconfirmed
            }
            show(.enrolment)
            return
        }
        guard dependencies.signer.hasKey() else {
            await lose(.keyLost)
            return
        }
        self.origin = origin
        if store.isLockedByOwner {
            // The app may have been closed before the lock was through.
            lock(nil)
            await endSession(at: origin)
        }
        await refreshSession(whenUnreachable: .offline)
    }

    /// Asks the gate whether the session cookie is still valid. Called on launch, when the app
    /// returns to the foreground, and when core turns a request away.
    func refreshSession(whenUnreachable notice: LockNotice? = nil) async {
        // The demo has no session on a gate.
        guard !isDemo else { return }
        lockIfEnded()
        switch phase {
        case .launching, .locked, .ready: break
        case .enrolment, .recoveryKey: return
        }
        guard let gate = gateClient() else { return }
        let launching = phase == .launching
        let asked = turn
        do {
            let status = try await gate.status()
            guard asked == turn else { return }
            let isHeld = dependencies.store.isLockedByOwner
            if status.revoked && !status.enrolled {
                await lose(.revoked)
            } else if !isHeld, let ends = status.sessionExpiresAt.flatMap(ISODate.parse),
                      ends > dependencies.now() {
                open(until: ends)
            } else if isHeld {
                lock(lockNotice)
            } else {
                // A cold start with no session is the ordinary unlock, not a lost session.
                lock(launching ? nil : .sessionEnded)
            }
        } catch {
            // Offline on launch: nothing is known, so ask for the unlock. Later, keep the screen.
            if launching, phase == .launching { lock(notice ?? .offline) }
        }
    }

    /// Locks an open session whose time is over, without asking the gate: off the network nothing
    /// else would close it.
    func lockIfEnded() {
        guard let left = timeLeft, left <= 0 else { return }
        lock(.sessionEnded)
    }

    /// Seconds until the open session ends. Nil when none is open.
    private var timeLeft: TimeInterval? {
        guard case .ready(let ends) = phase else { return nil }
        return ends.timeIntervalSince(dependencies.now())
    }

    /// Locks at the end of the session while the app stays in front.
    private func lockAtEnd() {
        ending?.cancel()
        ending = Task { [weak self] in
            while !Task.isCancelled, let left = self?.timeLeft, left > 0 {
                try? await Task.sleep(for: .seconds(left))
            }
            guard !Task.isCancelled else { return }
            self?.lockIfEnded()
        }
    }

    /// Face ID, then a signed login. A valid session skips the prompt, unless the owner locked the app.
    func unlock() async {
        guard !isBusy, let origin, let gate = gateClient() else { return }
        isBusy = true
        defer { isBusy = false }
        let asked = turn
        do {
            let status = try await gate.status()
            guard asked == turn else { return }
            if !dependencies.store.isLockedByOwner, let ends = status.sessionExpiresAt.flatMap(ISODate.parse),
               ends > dependencies.now() {
                open(until: ends)
                return
            }
            let ends = try await signIn(to: gate, at: origin, reason: "Unlock Eido")
            guard asked == turn else {
                // The owner locked the app again meanwhile, so this session goes too.
                await endSession(at: origin)
                return
            }
            signedIn()
            open(until: ends)
        } catch {
            guard asked == turn else { return }
            await handleUnlockFailure(error, from: gate)
        }
    }

    /// The gate refused a login itself, not one of the steps before it.
    private struct LoginRefused: Error {}

    /// Signs the gate's login challenge with the device key, after Face ID, and returns when the
    /// session ends.
    private func signIn(to gate: GateClient, at origin: ServerOrigin, reason: String) async throws -> Date {
        let signer = dependencies.signer
        guard let spki = WireFormat.spki(x963PublicKey: try signer.publicKey()) else {
            throw DeviceKeyError.keyMissing
        }
        let challenge = try await gate.loginOptions()
        let ceremony = WireFormat.ceremony(
            type: .login, challenge: challenge.challenge, rpId: challenge.rpId, origin: origin)
        let signature = try await signer.sign(ceremony.signedMessage, reason: reason)
        let assertion = DeviceAssertion(
            credentialId: WireFormat.credentialId(spki: spki),
            authenticatorData: Base64URL.encode(ceremony.authenticatorData),
            clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
            signature: Base64URL.encode(signature))
        let session: GateSession
        do {
            session = try await gate.login(assertion: assertion)
        } catch APIError.http(status: 403, _) {
            throw LoginRefused()
        }
        guard let ends = ISODate.parse(session.expiresAt) else { throw APIError.invalidResponse }
        return ends
    }

    /// Face ID just opened a session, so an earlier lock no longer holds.
    private func signedIn() {
        turn += 1
        refusals = 0
        dependencies.store.isLockedByOwner = false
    }

    private func handleUnlockFailure(_ error: any Error, from gate: GateClient) async {
        switch error {
        case DeviceKeyError.keyMissing: await lose(.keyLost)
        case DeviceKeyError.cancelled: lockNotice = .cancelled
        case DeviceKeyError.biometryFailed: lockNotice = .biometryFailed
        case APIError.unreachable: lockNotice = .offline
        case is LoginRefused:
            let asked = turn
            let isUnknown = await isKeyUnknown(to: gate)
            guard asked == turn else { return }
            if isUnknown { await lose(.revoked) } else { lockNotice = .failed }
        default: lockNotice = .failed
        }
    }

    /// The gate refuses a key it does not know and a challenge that ran out in the same words. It is
    /// the key when no device is set up any more, or when a second login in a row is refused too.
    private func isKeyUnknown(to gate: GateClient) async -> Bool {
        refusals += 1
        if refusals > 1 { return true }
        guard let status = try? await gate.status() else { return false }
        return !status.enrolled
    }

    // MARK: Enrolment

    /// Enrols this iPhone with a one-time code from the Mac: fetches the challenge, makes a
    /// Secure Enclave key, signs the proof of possession (Face ID), and posts it.
    func enrol(server: String, code: String) async {
        guard !isBusy else { return }
        enrolmentFailure = nil
        guard let origin = ServerOrigin(parsing: server) else {
            enrolmentFailure = .invalidServer
            return
        }
        let code = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.count >= 16 else {
            enrolmentFailure = .invalidCode
            return
        }
        isBusy = true
        defer { isBusy = false }
        do {
            let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
            let challenge = try await gate.enrolOptions(code: code)
            let registration = try await newKey(for: challenge, at: origin, reason: "Enrol this iPhone with Eido")
            let answer = try await send(.enrolment, to: origin) {
                try await gate.enrol(code: code, registration: registration)
            }
            guard let result = answer, let ends = ISODate.parse(result.expiresAt) else {
                await settle(.enrolment, at: origin)
                return
            }
            enrolled()
            if let key = result.recoveryKey { showRecoveryKey(key, until: ends) } else { open(until: ends) }
        } catch {
            enrolmentFailure = Self.enrolmentFailure(for: error)
        }
    }

    /// Makes a Secure Enclave key in place of any earlier one, and signs the proof of possession
    /// (Face ID). A failure leaves no key.
    private func newKey(
        for challenge: GateChallenge, at origin: ServerOrigin, reason: String
    ) async throws -> DeviceRegistration {
        let signer = dependencies.signer
        forgetSetup()
        do {
            guard let spki = WireFormat.spki(x963PublicKey: try await signer.createKey()) else {
                throw DeviceKeyError.keyMissing
            }
            let ceremony = WireFormat.ceremony(
                type: .create, challenge: challenge.challenge, rpId: challenge.rpId, origin: origin)
            let signature = try await signer.sign(ceremony.signedMessage, reason: reason)
            return DeviceRegistration(
                credentialId: WireFormat.credentialId(spki: spki),
                clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
                authenticatorData: Base64URL.encode(ceremony.authenticatorData),
                publicKey: Base64URL.encode(spki),
                signature: Base64URL.encode(signature))
        } catch {
            signer.deleteKey()
            throw error
        }
    }

    /// Sends the new key. From here the gate may know it, so only a refusal deletes it. Nil when no
    /// clear answer came back.
    private func send<Answer: Sendable>(
        _ setup: UnsettledSetup, to origin: ServerOrigin, _ request: @MainActor () async throws -> Answer
    ) async throws -> Answer? {
        let store = dependencies.store
        if let previous = store.origin, previous != origin { _ = dependencies.forgetSession(previous) }
        store.origin = origin
        self.origin = origin
        // Stored first: the app can be closed before the answer comes.
        store.unsettled = setup
        do {
            return try await request()
        } catch let error where APIError.isUnclear(error) {
            return nil
        } catch {
            dropKey()
            throw error
        }
    }

    /// Finds out whether the gate took the key it was sent, by signing in with it.
    private func settle(_ setup: UnsettledSetup, at origin: ServerOrigin) async {
        let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
        do {
            let ends = try await signIn(to: gate, at: origin, reason: "Check whether this iPhone is set up")
            let lostKey = try await cameWithRecoveryKey(setup, gate: gate)
            recoveryWindow = nil
            recoveryOrigin = nil
            enrolled()
            if lostKey { showRecoveryKey(nil, until: ends) } else { open(until: ends) }
        } catch {
            switch error {
            case is LoginRefused, DeviceKeyError.keyMissing:
                dropKey()
                enrolmentFailure = .notSetUp
                if setup == .recovery { recoveryNotice = .notSetUp }
            default:
                unsettled = setup
                enrolmentFailure = .unconfirmed
                if setup == .recovery { recoveryNotice = .unconfirmed }
            }
        }
    }

    /// The gate makes a recovery key with every recovery, and with an enrolment only for its first
    /// device, which is then the one key it lists.
    private func cameWithRecoveryKey(_ setup: UnsettledSetup, gate: GateClient) async throws -> Bool {
        guard setup == .enrolment else { return true }
        let list: DeviceKeyList = try await gate.api.get("/api/gate/passkeys")
        return list.passkeys.count == 1
    }

    /// Asks again whether the gate took this iPhone's key. Needs no new code.
    func checkSetup() async {
        guard !isBusy, let setup = unsettled, let origin else { return }
        enrolmentFailure = nil
        recoveryNotice = nil
        isBusy = true
        defer { isBusy = false }
        await settle(setup, at: origin)
    }

    private func dropKey() {
        dependencies.signer.deleteKey()
        forgetSetup()
    }

    private func forgetSetup() {
        dependencies.store.unsettled = nil
        unsettled = nil
    }

    private static func enrolmentFailure(for error: any Error) -> EnrolmentFailure {
        switch error {
        case DeviceKeyError.secureEnclaveUnavailable: .secureEnclaveUnavailable
        case DeviceKeyError.cancelled: .cancelled
        case DeviceKeyError.biometryFailed: .biometryFailed
        case APIError.unreachable: .offline
        case APIError.http(status: 403, _): .codeRejected
        default: .failed
        }
    }

    /// The device key is now the gate's credential, and its session is open.
    private func enrolled() {
        forgetSetup()
        signedIn()
        dependencies.store.isEnrolled = true
        dependencies.store.loss = nil
        loss = nil
        enrolmentFailure = nil
        recoveryNotice = nil
    }

    private func showRecoveryKey(_ key: String?, until ends: Date) {
        pendingSession = ends
        show(.recoveryKey(key))
    }

    private var pendingSession: Date?

    /// The owner has saved the recovery key, or read that it was lost; it is dropped from memory.
    func recoveryKeySaved() {
        open(until: pendingSession ?? dependencies.now().addingTimeInterval(12 * 3600))
        pendingSession = nil
    }

    // MARK: Recovery

    /// Starts recovery with the owner's recovery key, or picks up the one already pending on the
    /// gate. The gate holds it for 24 hours; any enrolled device or the web Admin page can cancel
    /// it meanwhile. The key itself stays with the screen and is never stored.
    func startRecovery(server: String, recoveryKey: String) async {
        guard !isBusy else { return }
        recoveryNotice = nil
        guard let origin = ServerOrigin(parsing: server) else {
            recoveryNotice = .invalidServer
            return
        }
        guard let key = Self.recoveryKey(recoveryKey) else {
            recoveryNotice = .invalidKey
            return
        }
        isBusy = true
        defer { isBusy = false }
        let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
        do {
            let body: RecoveryWindowBody
            if let pending = try await gate.status().recovery {
                body = pending
            } else {
                body = try await gate.recoverStart(recoveryKey: key)
            }
            guard let window = RecoveryWindow(body) else { throw APIError.invalidResponse }
            recoveryOrigin = origin
            recoveryWindow = window
        } catch {
            recoveryNotice = Self.recoveryNotice(for: error)
        }
    }

    /// Reads the pending window again: on return to the foreground and on request. A window that
    /// is gone was cancelled elsewhere, completed elsewhere, or lapsed.
    func refreshRecovery(keepingNotice: Bool = false) async {
        // While it is not known whether this iPhone finished it, a window that is gone was not cancelled.
        guard !isBusy, let origin = recoveryOrigin, recoveryWindow != nil, unsettled != .recovery else { return }
        isBusy = true
        defer { isBusy = false }
        let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
        do {
            if let body = try await gate.status().recovery, let window = RecoveryWindow(body) {
                recoveryWindow = window
                if !keepingNotice { recoveryNotice = nil }
            } else {
                recoveryWindow = nil
                if !keepingNotice { recoveryNotice = .ended }
            }
        } catch {
            recoveryNotice = Self.recoveryNotice(for: error)
        }
    }

    /// After the delay: a new Secure Enclave key (Face ID), registered in the same gate
    /// transaction that consumes the recovery key and issues its replacement.
    func completeRecovery(recoveryKey: String) async {
        guard !isBusy, let origin = recoveryOrigin, let window = recoveryWindow else { return }
        recoveryNotice = nil
        guard let key = Self.recoveryKey(recoveryKey) else {
            recoveryNotice = .invalidKey
            return
        }
        guard window.stage(at: dependencies.now()) == .ready else {
            recoveryNotice = .notReady
            return
        }
        isBusy = true
        do {
            let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
            let challenge = try await gate.recoverOptions(recoveryKey: key)
            let registration = try await newKey(for: challenge, at: origin, reason: "Recover Eido on this iPhone")
            let completed = try await send(.recovery, to: origin) {
                try await gate.recoverComplete(recoveryKey: key, registration: registration)
            }
            if let completed, let ends = ISODate.parse(completed.expiresAt) {
                recoveryWindow = nil
                recoveryOrigin = nil
                enrolled()
                showRecoveryKey(completed.recoveryKey, until: ends)
            } else {
                await settle(.recovery, at: origin)
            }
        } catch {
            recoveryNotice = Self.recoveryNotice(for: error)
        }
        isBusy = false
        // A refusal may mean the window was cancelled or lapsed: show what the gate holds now.
        if recoveryNotice == .refused || recoveryNotice == .notSetUp { await refreshRecovery(keepingNotice: true) }
    }

    /// The key as typed, trimmed. The gate ignores case, spaces and dashes and takes up to 64.
    private static func recoveryKey(_ typed: String) -> String? {
        let key = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        return key.isEmpty || key.count > 64 ? nil : key
    }

    private static func recoveryNotice(for error: any Error) -> RecoveryNotice {
        switch error {
        case DeviceKeyError.secureEnclaveUnavailable: .secureEnclaveUnavailable
        case DeviceKeyError.cancelled: .cancelled
        case DeviceKeyError.biometryFailed: .biometryFailed
        case APIError.unreachable: .offline
        case APIError.http(status: 403, _): .refused
        default: .failed
        }
    }

    // MARK: Transitions

    /// Core turned a request away as unauthenticated or forbidden. Returns true when the gate
    /// session has ended, so the app is back at the unlock screen.
    func coreRefusedRequest() async -> Bool {
        await refreshSession()
        if case .ready = phase { return false }
        return true
    }

    /// The gate of the Mac this iPhone is set up with. The demo's stands apart, in its session.
    func gateClient() -> GateClient? {
        guard let origin else { return nil }
        return GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
    }

    /// Opens the demo from the setup screen: made-up data answered inside the app, a key that lives
    /// in memory, and no network. The device key, the stored settings and the gate are not touched.
    func openDemo() {
        guard phase == .enrolment, !isBusy else { return }
        session = Session(
            origin: DemoServer.origin, transport: DemoServer(), signer: DemoSigner(), isDemo: true,
            recognizer: dependencies.makeRecognizer(), synthesizer: dependencies.makeSynthesizer(),
            refused: { false })
        phase = .ready(until: .distantFuture)
    }

    /// The owner locks the app: the gate ends the session, and the next open asks for Face ID. In
    /// the demo it goes back to the setup screen.
    func lockNow() async {
        guard case .ready = phase, let session else { return }
        if session.isDemo {
            show(.enrolment)
            return
        }
        turn += 1
        dependencies.store.isLockedByOwner = true
        lock(nil)
        await endSession(at: session.origin)
    }

    /// Forgets the session's cookies at once, then tells the gate to end it. When the Mac can't be
    /// reached the session ends there by itself.
    private func endSession(at origin: ServerOrigin) async {
        let cookies = dependencies.forgetSession(origin)
        guard !cookies.isEmpty else { return }
        let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
        try? await gate.logOut(carrying: cookies)
    }

    /// The owner took this iPhone off eido: forget the key, the session and the address.
    func forgetDevice() async {
        guard !isDemo else { return }
        await forget(because: nil)
        dependencies.store.origin = nil
        origin = nil
    }

    private func open(until ends: Date) {
        lockNotice = nil
        defer { lockAtEnd() }
        if case .ready = phase {
            phase = .ready(until: ends)
            return
        }
        if let origin {
            session = Session(
                origin: origin, transport: dependencies.transport, signer: dependencies.signer, isDemo: false,
                recognizer: dependencies.makeRecognizer(), synthesizer: dependencies.makeSynthesizer(),
                refused: { [weak self] in await self?.coreRefusedRequest() ?? true })
        }
        phase = .ready(until: ends)
    }

    /// The session leaves memory whole; the microphone closes first.
    private func dropSession() {
        ending?.cancel()
        ending = nil
        voice?.stop()
        session = nil
    }

    /// The app left the screen: the microphone closes and the loop ends.
    func pauseVoice() {
        voice?.stop()
    }

    private func lock(_ notice: LockNotice?) {
        dropSession()
        lockNotice = notice
        phase = .locked
    }

    /// The device can no longer sign in: forget the key and the session, remember why, and go
    /// back to enrolment.
    private func lose(_ reason: EnrolmentLoss) async {
        await forget(because: reason)
    }

    private func forget(because reason: EnrolmentLoss?) async {
        await signingOut?()
        dependencies.signer.deleteKey()
        if let origin { _ = dependencies.forgetSession(origin) }
        turn += 1
        refusals = 0
        forgetSetup()
        dependencies.store.isEnrolled = false
        dependencies.store.isLockedByOwner = false
        dependencies.store.loss = reason
        loss = reason
        enrolmentFailure = nil
        dropSession()
        phase = .enrolment
    }

    private func show(_ next: Phase) {
        dropSession()
        phase = next
    }
}
