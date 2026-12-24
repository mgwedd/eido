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
        let context = LAContext()
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            do {
                guard try await context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
                else { throw DeviceKeyError.biometryFailed }
            } catch let error as LAError {
                throw error.code == .userCancel || error.code == .appCancel || error.code == .systemCancel
                    ? DeviceKeyError.cancelled : DeviceKeyError.biometryFailed
            }
        }
        return try key.signature(for: message).derRepresentation
    }
}
