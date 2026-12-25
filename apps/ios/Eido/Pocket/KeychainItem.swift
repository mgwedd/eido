import Foundation
import Security

/// A place for one secret. The app uses the keychain, the tests and the demo their memory.
protocol SecretSlot: Sendable {
    func read() -> Data?
    /// Replaces what is there. False when it was not kept.
    func write(_ secret: Data) -> Bool
    func delete()
}

final class MemorySecret: SecretSlot, @unchecked Sendable {
    private let lock = NSLock()
    private var secret: Data?

    func read() -> Data? { lock.withLock { secret } }
    func write(_ secret: Data) -> Bool {
        lock.withLock { self.secret = secret }
        return true
    }
    func delete() { lock.withLock { secret = nil } }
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

    func read() -> Data? {
        var query = self.query
        query[kSecReturnData as String] = true
        var found: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess else { return nil }
        return found as? Data
    }

    func write(_ secret: Data) -> Bool {
        delete()
        var item = query
        item[kSecValueData as String] = secret
        item[kSecAttrAccessible as String] = access
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func delete() { SecItemDelete(query as CFDictionary) }
}
