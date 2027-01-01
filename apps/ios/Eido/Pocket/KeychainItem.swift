import Foundation
import Security

/// A place for one secret: the keychain, and in the tests their own memory.
protocol SecretSlot: Sendable {
    func read() -> Data?
    /// Replaces what is there. False when it was not kept.
    func write(_ secret: Data) -> Bool
    func delete()
}

/// One secret in this app's keychain that never leaves this iPhone and is in no backup.
struct KeychainItem: SecretSlot, @unchecked Sendable {
    let service: String
    let account: String
    /// One of the `kSecAttrAccessible...ThisDeviceOnly` values.
    let access: CFString

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false,
        ]
    }

    enum Found: Equatable, Sendable {
        case secret(Data)
        case nothing
        /// It may be there, and can't be read now: the iPhone is locked.
        case outOfReach
    }

    func find() -> Found {
        var query = self.query
        query[kSecReturnData as String] = true
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &found)
        if status == errSecSuccess, let secret = found as? Data { return .secret(secret) }
        return status == errSecItemNotFound ? .nothing : .outOfReach
    }

    func read() -> Data? { if case .secret(let secret) = find() { secret } else { nil } }

    func write(_ secret: Data) -> Bool {
        delete()
        var item = query
        item[kSecValueData as String] = secret
        item[kSecAttrAccessible as String] = access
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func delete() { SecItemDelete(query as CFDictionary) }
}
