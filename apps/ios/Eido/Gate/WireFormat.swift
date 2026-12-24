import CryptoKit
import Foundation

/// The WebAuthn-shaped envelope the gate verifies for a device key (ADR 0016).
///
/// The app builds what a platform authenticator would: `authenticatorData` (SHA-256 of the
/// relying party id, flags, a zero counter) and `clientDataJSON` (`type`, `challenge`, `origin`),
/// then signs `authenticatorData || SHA-256(clientDataJSON)` with ECDSA P-256 SHA-256.
enum CeremonyType: String, Sendable {
    /// Enrolment, a proof of possession of the new key.
    case create = "eido.device.create"
    /// Opening a session. The gate picks this challenge, so its type is one no approval takes.
    case login = "eido.device.login"
    /// An approval or a change to eido's settings.
    case get = "eido.device.get"
}

struct Ceremony: Equatable, Sendable {
    let authenticatorData: Data
    let clientDataJSON: Data

    /// What the device key signs.
    var signedMessage: Data {
        authenticatorData + Data(SHA256.hash(data: clientDataJSON))
    }
}

enum WireFormat {
    /// User present (bit 0) and user verified (bit 2). Face ID is the verification.
    static let flags: UInt8 = 0x05

    /// DER prefix of a P-256 SubjectPublicKeyInfo: SEQUENCE, the id-ecPublicKey and prime256v1
    /// algorithm identifier, then a BIT STRING that holds the 65-byte uncompressed point.
    private static let spkiPrefix = Data([
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
        0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ])

    /// The SubjectPublicKeyInfo DER of an uncompressed P-256 point (the 65 bytes
    /// `SecKeyCopyExternalRepresentation` returns). Nil for any other input.
    static func spki(x963PublicKey point: Data) -> Data? {
        guard point.count == 65, point.first == 0x04 else { return nil }
        return spkiPrefix + point
    }

    /// `base64url(SHA-256(SPKI DER))`: the credential id, bound to the key. The gate recomputes it.
    static func credentialId(spki: Data) -> String {
        Base64URL.encode(Data(SHA256.hash(data: spki)))
    }

    static func authenticatorData(rpId: String) -> Data {
        Data(SHA256.hash(data: Data(rpId.utf8))) + Data([flags]) + Data(repeating: 0, count: 4)
    }

    static func clientDataJSON(type: CeremonyType, challenge: String, origin: String) -> Data {
        let json = "{\"type\":\"\(escape(type.rawValue))\",\"challenge\":\"\(escape(challenge))\","
            + "\"origin\":\"\(escape(origin))\"}"
        return Data(json.utf8)
    }

    static func ceremony(
        type: CeremonyType, challenge: String, rpId: String, origin: ServerOrigin
    ) -> Ceremony {
        Ceremony(
            authenticatorData: authenticatorData(rpId: rpId),
            clientDataJSON: clientDataJSON(type: type, challenge: challenge, origin: origin.string)
        )
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
    }
}
