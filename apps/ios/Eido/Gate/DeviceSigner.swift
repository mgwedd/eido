import Foundation
import LocalAuthentication
import Security

/// The device key. The private half never leaves the Secure Enclave, and every signature asks
/// for a fresh Face ID match.
protocol DeviceSigner: Sendable {
    /// Whether the key may exist: false only when the system says that there is none. Never prompts.
    /// False after the biometric set changed, because the system deletes a `.biometryCurrentSet` key then.
    func hasKey() -> Bool
    /// Replaces any earlier key with a new one and returns its public point (65 bytes, uncompressed).
    func createKey() async throws -> Data
    /// The public point of the existing key.
    func publicKey() throws -> Data
    /// DER ECDSA P-256 SHA-256 signature over `message`, after a Face ID prompt that shows `reason`.
    func sign(_ message: Data, reason: String) async throws -> Data
    func deleteKey()
}

enum DeviceKeyError: Error, Equatable {
    /// This device has no Secure Enclave (the simulator) or no passcode set.
    case secureEnclaveUnavailable
    /// The key is gone, for one of the reasons `EnrolmentLoss.keyLost` gives.
    case keyMissing
    case cancelled
    /// Face ID did not match, or is locked out.
    case biometryFailed
    case system(Int)
}

/// The Secure Enclave P-256 key of ADR 0016: `kSecAttrTokenIDSecureEnclave`, access control
/// `.privateKeyUsage` + `.biometryCurrentSet`, only on this device and only with a passcode set.
struct SecureEnclaveSigner: DeviceSigner {
    private static let tag = Data("dev.eido.device-key".utf8)

    func hasKey() -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        var query = Self.keyQuery()
        query[kSecUseAuthenticationContext as String] = context
        query[kSecReturnRef as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return Self.mayHaveKey(status)
    }

    /// Only "not found" says that there is no key. A key behind biometry answers "interaction not
    /// allowed", and any other failure says nothing about it, so the key is not given up for one.
    static func mayHaveKey(_ status: OSStatus) -> Bool {
        status != errSecItemNotFound
    }

    func createKey() async throws -> Data {
        try await Task.detached { try Self.createKeySync() }.value
    }

    func publicKey() throws -> Data {
        try Self.publicKeyData(of: Self.loadKey(context: nil))
    }

    func sign(_ message: Data, reason: String) async throws -> Data {
        try await Task.detached {
            let context = LAContext()
            context.localizedReason = reason
            let key = try Self.loadKey(context: context)
            var error: Unmanaged<CFError>?
            // The call blocks while the system shows Face ID, so it runs off the main actor.
            guard let signature = SecKeyCreateSignature(
                key, .ecdsaSignatureMessageX962SHA256, message as CFData, &error
            ) else { throw Self.map(error?.takeRetainedValue()) }
            return signature as Data
        }.value
    }

    func deleteKey() {
        SecItemDelete(Self.keyQuery() as CFDictionary)
    }

    // MARK: - Keychain

    private static func keyQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        ]
    }

    private static func createKeySync() throws -> Data {
        SecItemDelete(keyQuery() as CFDictionary)
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly,
            [.privateKeyUsage, .biometryCurrentSet],
            &accessError
        ) else { throw map(accessError?.takeRetainedValue()) }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag,
                kSecAttrAccessControl as String: access,
            ] as [String: Any],
        ]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw map(error?.takeRetainedValue(), creating: true)
        }
        return try publicKeyData(of: key)
    }

    private static func loadKey(context: LAContext?) throws -> SecKey {
        var query = keyQuery()
        query[kSecReturnRef as String] = true
        if let context { query[kSecUseAuthenticationContext as String] = context }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let item else {
            throw status == errSecItemNotFound ? DeviceKeyError.keyMissing : map(status: status)
        }
        guard CFGetTypeID(item) == SecKeyGetTypeID() else { throw DeviceKeyError.keyMissing }
        // The type id was just checked, so the cast cannot fail.
        return item as! SecKey
    }

    private static func publicKeyData(of key: SecKey) throws -> Data {
        guard let publicKey = SecKeyCopyPublicKey(key) else { throw DeviceKeyError.keyMissing }
        var error: Unmanaged<CFError>?
        guard let data = SecKeyCopyExternalRepresentation(publicKey, &error) else {
            throw map(error?.takeRetainedValue())
        }
        return data as Data
    }

    // MARK: - Errors

    private static func map(_ error: CFError?, creating: Bool = false) -> DeviceKeyError {
        guard let error else { return .system(Int(errSecInternalError)) }
        return map(status: OSStatus(CFErrorGetCode(error)), domain: CFErrorGetDomain(error) as String,
                   creating: creating)
    }

    private static func map(
        status: OSStatus, domain: String = NSOSStatusErrorDomain, creating: Bool = false
    ) -> DeviceKeyError {
        if domain == LAError.errorDomain {
            switch LAError.Code(rawValue: Int(status)) {
            case .userCancel, .appCancel, .systemCancel: return .cancelled
            case .biometryNotAvailable, .passcodeNotSet: return creating ? .secureEnclaveUnavailable : .biometryFailed
            default: return .biometryFailed
            }
        }
        switch status {
        case errSecUserCanceled: return .cancelled
        // Making a `.biometryCurrentSet` key fails with this when no Face ID is set up, as in the
        // simulator; signing fails with it when Face ID did not match.
        case errSecAuthFailed: return creating ? .secureEnclaveUnavailable : .biometryFailed
        case errSecItemNotFound: return .keyMissing
        // The simulator, and a device with no passcode, cannot make a Secure Enclave key.
        case errSecUnimplemented, errSecParam, errSecNotAvailable, errSecMissingEntitlement:
            return creating ? .secureEnclaveUnavailable : .system(Int(status))
        default: return .system(Int(status))
        }
    }
}
