import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// A key that something on this iPhone is sealed to: the copy, or what was written here. Each has its own,
/// and neither is the key that signs (`DeviceSigner`). It only opens, and only after Face ID.
protocol PocketKey: Sendable {
    /// Whether there is a key that can still open something. False also for one made for a Face ID that
    /// is no longer set up. Never prompts.
    func hasKey() -> Bool
    /// Replaces any earlier key and returns the new one's public point (65 bytes, uncompressed).
    func createKey() async throws -> Data
    /// The public point of the key there is. Never prompts.
    func publicKey() throws -> Data
    /// Asks for Face ID once. What it returns opens as often as needed until it is closed.
    func unlock(reason: String) async throws -> any PocketOpener
    func deleteKey()
}

/// A key after one Face ID.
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

    /// Seals to a public point, as the gate does. The phone seals only what was written on it, to itself.
    static func seal(_ text: Data, info: Data, to point: Data) throws -> Data {
        let key = try P256.KeyAgreement.PublicKey(x963Representation: point)
        var sender = try HPKE.Sender(recipientKey: key, ciphersuite: suite, info: info)
        return try sender.encapsulatedKey + sender.seal(text)
    }
}

/// A P-256 key agreement key in the Secure Enclave: `.privateKeyUsage` and `.biometryCurrentSet`, only
/// on this device and only with a passcode set.
///
/// The Enclave hands out the private half only as a blob that it alone can use. The blob is kept in the
/// keychain, under the same terms as the key, beside the public point. When Face ID is set up anew the
/// blob stays and the Enclave refuses it. So the state of Face ID is kept beside it too: when that has
/// changed, the key counts as gone before anything more is sealed to it.
struct SecureEnclavePocketKey: PocketKey {
    /// What the copy is sealed to. The gate knows its public point.
    static let copy = SecureEnclavePocketKey(account: "copy-key")
    /// What is written here is sealed to. Nobody else knows it, and turning the copy off leaves it alone.
    static let draft = SecureEnclavePocketKey(account: "draft-key")

    private struct Kept: Codable {
        let blob: Data
        let point: Data
        /// Names the Face ID it was made for, and says nothing about it. Nil when iOS did not say.
        let faces: Data?
    }

    private let item: KeychainItem

    private init(account: String) {
        item = KeychainItem(
            service: "dev.eido.pocket", account: account, access: kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly)
    }

    private func kept() -> Kept? { item.read().flatMap { try? JSONDecoder().decode(Kept.self, from: $0) } }

    func hasKey() -> Bool {
        switch item.find() {
        case .nothing: return false
        case .outOfReach: return true
        case .secret(let secret):
            guard let kept = try? JSONDecoder().decode(Kept.self, from: secret) else { return false }
            guard let made = kept.faces, let faces = FaceID.faces() else { return true }
            return made == faces
        }
    }

    func createKey() async throws -> Data {
        guard SecureEnclave.isAvailable,
              let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], nil),
              // Making a key that asks for Face ID fails when none is set up.
              let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(accessControl: access),
              let kept = try? JSONEncoder().encode(
                Kept(blob: key.dataRepresentation, point: key.publicKey.x963Representation, faces: FaceID.faces())),
              item.write(kept)
        else { throw DeviceKeyError.secureEnclaveUnavailable }
        return key.publicKey.x963Representation
    }

    func publicKey() throws -> Data {
        guard let kept = kept() else { throw DeviceKeyError.keyMissing }
        return kept.point
    }

    func unlock(reason: String) async throws -> any PocketOpener {
        guard hasKey(), let kept = kept() else { throw DeviceKeyError.keyMissing }
        // A context of its own each time, so no other key opens with this match.
        let context = LAContext()
        // The passcode never opens the copy, so the button that offers it stays away.
        context.localizedFallbackTitle = ""
        try await FaceID.ask(context, reason: reason)
        guard let key = try? SecureEnclave.P256.KeyAgreement.PrivateKey(
            dataRepresentation: kept.blob, authenticationContext: context),
            // Face ID matched just now, so a key that still does nothing was made for another set of faces.
            (try? key.sharedSecretFromKeyAgreement(with: key.publicKey)) != nil
        else {
            context.invalidate()
            throw DeviceKeyError.keyMissing
        }
        return EnclaveOpener(key: key, context: context)
    }

    func deleteKey() { item.delete() }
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
    /// Changes when a face or a finger is added or taken away. Nil when iOS does not say, as while
    /// Face ID is locked out.
    static func faces() -> Data? {
        let context = LAContext()
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else { return nil }
        return context.domainState.biometry.stateHash
    }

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
