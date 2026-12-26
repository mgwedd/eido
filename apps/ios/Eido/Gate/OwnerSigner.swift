import Foundation
import Observation

/// Signs one challenge with this iPhone's key, after Face ID. The only way the open session signs
/// anything: approvals and changes to eido's own settings both come through here.
@MainActor
@Observable
final class OwnerSigner {
    /// Another signature is already waiting for Face ID.
    struct Busy: Error {}

    /// Face ID is on screen. The privacy cover stays away then, so what is being approved stays in view.
    private(set) var isSigning = false

    private let signer: any DeviceSigner
    private let origin: ServerOrigin

    init(signer: any DeviceSigner, origin: ServerOrigin) {
        self.signer = signer
        self.origin = origin
    }

    /// `reason` is what the Face ID prompt says. A sign-in, which confirms again that the owner is
    /// there, has a type of its own, so it can never pass for an approval.
    func sign(challenge: String, reason: String, as type: CeremonyType = .get) async throws -> DeviceAssertion {
        guard !isSigning else { throw Busy() }
        isSigning = true
        defer { isSigning = false }
        guard let spki = WireFormat.spki(x963PublicKey: try signer.publicKey()) else {
            throw DeviceKeyError.keyMissing
        }
        let ceremony = WireFormat.ceremony(type: type, challenge: challenge, rpId: origin.rpId, origin: origin)
        let signature = try await signer.sign(ceremony.signedMessage, reason: reason)
        return DeviceAssertion(
            credentialId: WireFormat.credentialId(spki: spki),
            authenticatorData: Base64URL.encode(ceremony.authenticatorData),
            clientDataJSON: Base64URL.encode(ceremony.clientDataJSON),
            signature: Base64URL.encode(signature))
    }
}
