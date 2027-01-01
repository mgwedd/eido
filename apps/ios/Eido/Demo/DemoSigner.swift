import CryptoKit
import Foundation
import LocalAuthentication

/// The demo's key: made when the demo opens, held in memory, known to no Mac. Where Face ID is set
/// up it still asks, so approving feels as it does for real; elsewhere it signs at once, because
/// nothing it signs has any effect.
struct DemoSigner: DeviceSigner {
    private let key = P256.Signing.PrivateKey()

    func hasKey() -> Bool { true }
    func createKey() async throws -> Data { try publicKey() }
    func publicKey() throws -> Data { key.publicKey.x963Representation }
    func deleteKey() {}

    func sign(_ message: Data, reason: String) async throws -> Data {
        try await DemoFace.ask(reason)
        return try key.signature(for: message).derRepresentation
    }
}

/// Face ID in the demo: it asks where it is set up, and otherwise says yes at once.
enum DemoFace {
    static func ask(_ reason: String) async throws {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else { return }
        try await FaceID.ask(context, reason: reason)
    }
}

/// A key of the demo's copy or outbox: made when the demo opens and held in memory, like the one that
/// signs. It opens and seals for real, so the demo reads its copy the way a real one is read.
final class DemoPocketKey: PocketKey, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?
    private var isQuiet = false

    init() { key = P256.KeyAgreement.PrivateKey() }

    func hasKey() -> Bool { lock.withLock { key != nil } }

    func createKey() async throws -> Data {
        let fresh = P256.KeyAgreement.PrivateKey()
        lock.withLock { key = fresh }
        return fresh.publicKey.x963Representation
    }

    func publicKey() throws -> Data {
        guard let key = lock.withLock({ key }) else { throw DeviceKeyError.keyMissing }
        return key.publicKey.x963Representation
    }

    func unlock(reason: String) async throws -> any PocketOpener {
        if !lock.withLock({ isQuiet }) { try await DemoFace.ask(reason) }
        guard let key = lock.withLock({ key }) else { throw DeviceKeyError.keyMissing }
        return DemoOpener(key: key)
    }

    func deleteKey() { lock.withLock { key = nil } }

    /// The demo starts with its copy in use, which the owner of a real one allowed with Face ID before.
    func setQuiet(_ isQuiet: Bool) { lock.withLock { self.isQuiet = isQuiet } }
}

private final class DemoOpener: PocketOpener, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?

    init(key: P256.KeyAgreement.PrivateKey) { self.key = key }

    func open(_ sealed: Data, info: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw PocketError.closed }
        return try PocketSeal.open(sealed, info: info, with: key)
    }

    func close() { lock.withLock { key = nil } }
}

/// The place of the demo's ticket, in memory.
final class DemoSecret: SecretSlot, @unchecked Sendable {
    private let lock = NSLock()
    private var secret: Data?

    func read() -> Data? { lock.withLock { secret } }
    func write(_ secret: Data) -> Bool {
        lock.withLock { self.secret = secret }
        return true
    }
    func delete() { lock.withLock { secret = nil } }
}
