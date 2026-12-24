import Foundation
import Observation

enum Phase: Equatable {
    case launching
    case enrolment
    /// Shown once, after the gate's first enrolment. Held in memory only.
    case recoveryKey(String)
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
    /// Drops the gate's cookies for an origin, so an old session cannot outlive its enrolment.
    let forgetSession: @Sendable (ServerOrigin) -> Void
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
                guard let url = origin.url("/api/gate") else { return }
                let storage = HTTPCookieStorage.shared
                for cookie in storage.cookies(for: url) ?? [] { storage.deleteCookie(cookie) }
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
            show(.enrolment)
            return
        }
        guard dependencies.signer.hasKey() else {
            await lose(.keyLost)
            return
        }
        self.origin = origin
        await refreshSession(whenUnreachable: .offline)
    }

    /// Asks the gate whether the session cookie is still valid. Called on launch, when the app
    /// returns to the foreground, and when core turns a request away.
    func refreshSession(whenUnreachable notice: LockNotice? = nil) async {
        // The demo has no session on a gate.
        guard !isDemo else { return }
        switch phase {
        case .launching, .locked, .ready: break
        case .enrolment, .recoveryKey: return
        }
        guard let gate = gateClient() else { return }
        let launching = phase == .launching
        do {
            let status = try await gate.status()
            if status.revoked && !status.enrolled {
                await lose(.revoked)
            } else if let ends = status.sessionExpiresAt.flatMap(ISODate.parse),
                      ends > dependencies.now() {
                open(until: ends)
            } else {
                // A cold start with no session is the ordinary unlock, not a lost session.
                lock(launching ? nil : .sessionEnded)
            }
        } catch {
            // Offline on launch: nothing is known, so ask for the unlock. Later, keep the screen.
            if launching { lock(notice ?? .offline) }
        }
    }

    /// Face ID, then a signed login. A valid session skips the prompt.
    func unlock() async {
        guard !isBusy, let origin, let gate = gateClient() else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let status = try await gate.status()
            if let ends = status.sessionExpiresAt.flatMap(ISODate.parse), ends > dependencies.now() {
                open(until: ends)
                return
            }
            let signer = dependencies.signer
            guard let spki = WireFormat.spki(x963PublicKey: try signer.publicKey()) else {
                await lose(.keyLost)
                return
            }
            let challenge = try await gate.loginOptions()
            let ceremony = WireFormat.ceremony(
                type: .get, challenge: challenge.challenge, rpId: challenge.rpId, origin: origin)
            let signature = try await signer.sign(ceremony.signedMessage, reason: "Unlock Eido")
            let session = try await gate.login(
                assertion: DeviceAssertion(
                    credentialId: WireFormat.credentialId(spki: spki),
                    authenticatorData: Base64URL.encode(ceremony.authenticatorData),
                    clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
                    signature: Base64URL.encode(signature)))
            guard let ends = ISODate.parse(session.expiresAt) else { throw APIError.invalidResponse }
            open(until: ends)
        } catch {
            await handleUnlockFailure(error)
        }
    }

    private func handleUnlockFailure(_ error: any Error) async {
        switch error {
        case DeviceKeyError.keyMissing: await lose(.keyLost)
        case DeviceKeyError.cancelled: lockNotice = .cancelled
        case DeviceKeyError.biometryFailed: lockNotice = .biometryFailed
        case APIError.unreachable: lockNotice = .offline
        // The gate gives one generic refusal for an unknown, revoked or wrong-origin key. The
        // origin matched at enrolment, so the key is the cause.
        case APIError.http(status: 403, _): await lose(.revoked)
        default: lockNotice = .failed
        }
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
        let signer = dependencies.signer
        var madeKey = false
        do {
            let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
            let challenge = try await gate.enrolOptions(code: code)
            let point = try await signer.createKey()
            madeKey = true
            guard let spki = WireFormat.spki(x963PublicKey: point) else {
                throw DeviceKeyError.keyMissing
            }
            let ceremony = WireFormat.ceremony(
                type: .create, challenge: challenge.challenge, rpId: challenge.rpId, origin: origin)
            let signature = try await signer.sign(
                ceremony.signedMessage, reason: "Enrol this iPhone with Eido")
            let result = try await gate.enrol(
                code: code,
                registration: DeviceRegistration(
                    credentialId: WireFormat.credentialId(spki: spki),
                    clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
                    authenticatorData: Base64URL.encode(ceremony.authenticatorData),
                    publicKey: Base64URL.encode(spki),
                    signature: Base64URL.encode(signature)))
            guard let ends = ISODate.parse(result.expiresAt) else { throw APIError.invalidResponse }
            enrolled(at: origin, until: ends, recoveryKey: result.recoveryKey)
        } catch {
            if madeKey { signer.deleteKey() }
            enrolmentFailure = Self.enrolmentFailure(for: error)
        }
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

    /// The device key is now the gate's credential: remember the origin, and show a new recovery
    /// key once before the session opens.
    private func enrolled(at origin: ServerOrigin, until ends: Date, recoveryKey: String?) {
        if let previous = dependencies.store.origin, previous != origin {
            dependencies.forgetSession(previous)
        }
        dependencies.store.origin = origin
        dependencies.store.isEnrolled = true
        dependencies.store.loss = nil
        self.origin = origin
        loss = nil
        if let recoveryKey {
            pendingSession = ends
            show(.recoveryKey(recoveryKey))
        } else {
            open(until: ends)
        }
    }

    private var pendingSession: Date?

    /// The owner has saved the recovery key; it is dropped from memory.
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
        guard !isBusy, let origin = recoveryOrigin, recoveryWindow != nil else { return }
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
        let signer = dependencies.signer
        var madeKey = false
        do {
            let gate = GateClient(api: APIClient(origin: origin, transport: dependencies.transport))
            let challenge = try await gate.recoverOptions(recoveryKey: key)
            let point = try await signer.createKey()
            madeKey = true
            guard let spki = WireFormat.spki(x963PublicKey: point) else {
                throw DeviceKeyError.keyMissing
            }
            let ceremony = WireFormat.ceremony(
                type: .create, challenge: challenge.challenge, rpId: challenge.rpId, origin: origin)
            let signature = try await signer.sign(
                ceremony.signedMessage, reason: "Recover Eido on this iPhone")
            let completed = try await gate.recoverComplete(
                recoveryKey: key,
                registration: DeviceRegistration(
                    credentialId: WireFormat.credentialId(spki: spki),
                    clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
                    authenticatorData: Base64URL.encode(ceremony.authenticatorData),
                    publicKey: Base64URL.encode(spki),
                    signature: Base64URL.encode(signature)))
            guard let ends = ISODate.parse(completed.expiresAt) else { throw APIError.invalidResponse }
            isBusy = false
            recoveryWindow = nil
            recoveryOrigin = nil
            enrolled(at: origin, until: ends, recoveryKey: completed.recoveryKey)
        } catch {
            if madeKey { signer.deleteKey() }
            isBusy = false
            recoveryNotice = Self.recoveryNotice(for: error)
            // A refusal may mean the window was cancelled or lapsed: show what the gate holds now.
            if recoveryNotice == .refused { await refreshRecovery(keepingNotice: true) }
        }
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
        // The screen locks even when the Mac can't be reached; the gate ends the session by itself.
        lock(nil)
        try? await session.gate.logOut()
        dependencies.forgetSession(session.origin)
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
        if let origin { dependencies.forgetSession(origin) }
        dependencies.store.isEnrolled = false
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
