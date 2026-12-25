import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// The key that the copy on this iPhone is sealed to. It is not the key that signs (`DeviceSigner`):
/// it only opens, and only after Face ID.
protocol PocketKey: Sendable {
    /// Whether there is a key. Never prompts.
    func hasKey() -> Bool
    /// Replaces any earlier key and returns the new one's public point (65 bytes, uncompressed).
    func createKey() async throws -> Data
    /// The public point of the key there is. Never prompts.
    func publicKey() throws -> Data
    /// Asks for Face ID once. What it returns opens as often as needed until it is closed.
    func unlock(reason: String) async throws -> any PocketOpener
    func deleteKey()
}

/// The copy key after one Face ID.
protocol PocketOpener: Sendable {
    /// Opens `enc (65) || ciphertext || tag (16)`. Throws `PocketError.notOurs` for anything that was
    /// not sealed to this key for this `info`, or once it is closed.
    func open(_ sealed: Data, info: Data) throws -> Data
    func close()
}

/// HPKE (RFC 9180) in the one form eido uses: base mode, a single message, empty aad.
enum PocketSeal {
    static var suite: HPKE.Ciphersuite { .P256_SHA256_AES_GCM_256 }
    /// `enc`, an uncompressed P-256 point.
    static let pointBytes = 65
    static let tagBytes = 16

    static func open(
        _ sealed: Data, info: Data, with key: some HPKEDiffieHellmanPrivateKey
    ) throws -> Data {
        guard sealed.count >= pointBytes + tagBytes else { throw PocketError.notOurs }
        do {
            var recipient = try HPKE.Recipient(
                privateKey: key, ciphersuite: suite, info: info, encapsulatedKey: Data(sealed.prefix(pointBytes)))
            return try recipient.open(Data(sealed.dropFirst(pointBytes)))
        } catch {
            throw PocketError.notOurs
        }
    }

    /// Seals to a public point, as the gate does. The phone seals only its own outbox key, to itself.
    static func seal(_ text: Data, info: Data, to point: Data) throws -> Data {
        let key = try P256.KeyAgreement.PublicKey(x963Representation: point)
        var sender = try HPKE.Sender(recipientKey: key, ciphersuite: suite, info: info)
        return try sender.encapsulatedKey + sender.seal(text)
    }
}

/// The P-256 key agreement key in the Secure Enclave: `.privateKeyUsage` and `.biometryCurrentSet`,
/// only on this device and only with a passcode set.
///
/// The Enclave hands out the private half only as a blob that it alone can use. The blob is kept in the
/// keychain, under the same terms as the key, beside the public point. When Face ID is set up anew the
/// blob stays and the Enclave refuses it, so `unlock` finds that out and says that the key is gone.
struct SecureEnclavePocketKey: PocketKey {
    private static let item = KeychainItem(
        service: "dev.eido.pocket", account: "copy-key", access: kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly)

    private struct Kept: Codable {
        let blob: Data
        let point: Data
    }

    private static func kept() -> Kept? {
        item.read().flatMap { try? JSONDecoder().decode(Kept.self, from: $0) }
    }

    func hasKey() -> Bool { Self.kept() != nil }

    func createKey() async throws -> Data {
        Self.item.delete()
        guard SecureEnclave.isAvailable,
              let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], nil),
              // Making a key that asks for Face ID fails when none is set up.
              let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access),
              let kept = try? JSONEncoder().encode(
                Kept(blob: key.dataRepresentation, point: key.publicKey.x963Representation)),
              Self.item.write(kept)
        else { throw DeviceKeyError.secureEnclaveUnavailable }
        return key.publicKey.x963Representation
    }

    func publicKey() throws -> Data {
        guard let kept = Self.kept() else { throw DeviceKeyError.keyMissing }
        return kept.point
    }

    func unlock(reason: String) async throws -> any PocketOpener {
        guard let kept = Self.kept() else { throw DeviceKeyError.keyMissing }
        let context = LAContext()
        // The passcode never opens the copy, so the button that offers it stays away.
        context.localizedFallbackTitle = ""
        try await FaceID.ask(context, reason: reason)
        return try await Task.detached {
            guard let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(
                dataRepresentation: kept.blob, authenticationContext: context),
                // Face ID matched just now, so a key that still does nothing was made for another set of faces.
                (try? key.sharedSecretFromKeyAgreement(with: key.publicKey)) != nil
            else {
                context.invalidate()
                throw DeviceKeyError.keyMissing
            }
            return EnclaveOpener(key: key, context: context)
        }.value
    }

    func deleteKey() { Self.item.delete() }
}

/// Holds the Enclave's key with the Face ID match that opened it.
private final class EnclaveOpener: PocketOpener, @unchecked Sendable {
    private let lock = NSLock()
    private var key: SecureEnclave.P256.KeyAgreement.PrivateKey?
    private let context: LAContext

    init(key: SecureEnclave.P256.KeyAgreement.PrivateKey, context: LAContext) {
        self.key = key
        self.context = context
    }

    func open(_ sealed: Data, info: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw PocketError.closed }
        return try PocketSeal.open(sealed, info: info, with: key)
    }

    func close() {
        lock.withLock { key = nil }
        context.invalidate()
    }
}

/// One Face ID match, with the reasons it can fail in this app's own words.
enum FaceID {
    static func ask(_ context: LAContext, reason: String) async throws {
        do {
            guard try await context.evaluatePolicy(
                .deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
            else { throw DeviceKeyError.biometryFailed }
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .appCancel, .systemCancel: throw DeviceKeyError.cancelled
            // No face is set up any more, and the key went with the last one.
            case .biometryNotEnrolled, .passcodeNotSet: throw DeviceKeyError.keyMissing
            default: throw DeviceKeyError.biometryFailed
            }
        }
    }
}

/// A key in memory, for the tests and the demo. Nothing real is ever sealed to one.
final class SoftwarePocketKey: PocketKey, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?
    private var failure: DeviceKeyError?
    private var unlocked = 0

    init(_ key: P256.KeyAgreement.PrivateKey? = nil) { self.key = key }

    /// How often it was unlocked, each of which is a Face ID on a real iPhone.
    var unlocks: Int { lock.withLock { unlocked } }
    func failNextUnlock(with error: DeviceKeyError) { lock.withLock { failure = error } }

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
        try lock.withLock {
            if let failure {
                self.failure = nil
                throw failure
            }
            guard let key else { throw DeviceKeyError.keyMissing }
            unlocked += 1
            return SoftwareOpener(key: key)
        }
    }

    func deleteKey() { lock.withLock { key = nil } }
}

private final class SoftwareOpener: PocketOpener, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?

    init(key: P256.KeyAgreement.PrivateKey) { self.key = key }

    func open(_ sealed: Data, info: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw PocketError.closed }
        return try PocketSeal.open(sealed, info: info, with: key)
    }

    func close() { lock.withLock { key = nil } }
}
