import Foundation
import Security
import Testing

@testable import Eido

struct SecureEnclaveSignerTests {
    @Test("only a key that is not found is no key: any other answer of the Keychain keeps it")
    func keyStands() {
        #expect(!SecureEnclaveSigner.mayHaveKey(errSecItemNotFound))
        for status in [errSecSuccess, errSecInteractionNotAllowed, errSecAuthFailed, errSecNotAvailable, errSecIO] {
            #expect(SecureEnclaveSigner.mayHaveKey(status))
        }
    }

    #if targetEnvironment(simulator)
    @Test("the simulator has no Secure Enclave: creating a key says so and stores nothing")
    func simulatorHasNone() async {
        let signer = SecureEnclaveSigner()
        signer.deleteKey()
        await #expect(throws: DeviceKeyError.secureEnclaveUnavailable) {
            _ = try await signer.createKey()
        }
        #expect(!signer.hasKey())
    }

    @Test("signing with no key is the missing-key error, without a prompt")
    func noKey() async {
        let signer = SecureEnclaveSigner()
        signer.deleteKey()
        await #expect(throws: DeviceKeyError.keyMissing) {
            _ = try await signer.sign(Data([1]), reason: "test")
        }
    }
    #endif
}
