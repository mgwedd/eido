import Foundation
import Testing

@testable import Eido

struct SecureEnclaveSignerTests {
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
