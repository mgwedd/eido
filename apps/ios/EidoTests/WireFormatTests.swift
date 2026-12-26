import CryptoKit
import Foundation
import Testing

@testable import Eido

/// Expected values were computed outside the app with openssl (`ec -pubout -outform DER`,
/// `dgst -sha256`), not with the code under test.
struct WireFormatTests {
    private static let point = Data(hex: "0402fd447cf4081d3821a4a4ae035149a7f6be14f698b315a2fdf8fc048e2cf2bbee46091e87976ab1037590f498485a249323d2b3319b048db0553c69b7c7b8a4")
    private static let spkiHex = "3059301306072a8648ce3d020106082a8648ce3d0301070342000402fd447cf4081d3821a4a4ae035149a7f6be14f698b315a2fdf8fc048e2cf2bbee46091e87976ab1037590f498485a249323d2b3319b048db0553c69b7c7b8a4"

    @Test("wraps the uncompressed point in the P-256 SubjectPublicKeyInfo DER")
    func spki() {
        #expect(WireFormat.spki(x963PublicKey: Self.point) == Data(hex: Self.spkiHex))
    }

    @Test("refuses a point that is not a 65-byte uncompressed key")
    func spkiRejects() {
        #expect(WireFormat.spki(x963PublicKey: Self.point.dropFirst()) == nil)
        #expect(WireFormat.spki(x963PublicKey: Data([0x02]) + Self.point.dropFirst()) == nil)
    }

    @Test("credential id is base64url of SHA-256 of the SPKI")
    func credentialId() {
        let id = WireFormat.credentialId(spki: Data(hex: Self.spkiHex))
        #expect(id == "czYRQ4M48jQ14kOPCmj1puBQg86lAJboUI4pP08qygg")
        #expect(id.count == 43)
    }

    @Test("authenticator data is rpId hash, flags 0x05, zero counter")
    func authenticatorData() {
        let expected = Data(hex: "c320f23806d02241377b67b826802454fd9ceca035644a06b44962b92b2dd679" + "05" + "00000000")
        #expect(WireFormat.authenticatorData(rpId: "eido.example.invalid") == expected)
    }

    @Test("client data JSON has exactly type, challenge, origin in that order")
    func clientData() {
        let json = WireFormat.clientDataJSON(
            type: .get, challenge: "Y2hhbGxlbmdl", origin: "https://eido.example.invalid:8443")
        #expect(String(decoding: json, as: UTF8.self)
            == #"{"type":"eido.device.get","challenge":"Y2hhbGxlbmdl","origin":"https://eido.example.invalid:8443"}"#)
    }

    @Test("enrolment uses the create type")
    func createType() {
        let json = WireFormat.clientDataJSON(type: .create, challenge: "abc", origin: "https://eido.example.invalid")
        #expect(String(decoding: json, as: UTF8.self).hasPrefix(#"{"type":"eido.device.create","#))
    }

    @Test("a login has a type of its own, so its signature never passes for an approval")
    func loginType() {
        let json = WireFormat.clientDataJSON(type: .login, challenge: "abc", origin: "https://eido.example.invalid")
        #expect(String(decoding: json, as: UTF8.self).hasPrefix(#"{"type":"eido.device.login","#))
    }

    @Test("the signed message is authenticator data followed by the hash of the client data")
    func signedMessage() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
        let ceremony = WireFormat.ceremony(type: .get, challenge: "Y2hhbGxlbmdl", rpId: origin.rpId, origin: origin)
        // SHA-256 of the client data above, from openssl.
        let expected = Data(hex: "c320f23806d02241377b67b826802454fd9ceca035644a06b44962b92b2dd679" + "05" + "00000000"
            + "9ef25fa2d4c5d77e4e75f418ca87ad378377d318fb7fada23d0651f512b49f98")
        #expect(ceremony.signedMessage == expected)
    }

    @Test("a signature over the signed message verifies against the SPKI, as the gate checks it")
    func signatureVerifies() throws {
        let key = P256.Signing.PrivateKey()
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let ceremony = WireFormat.ceremony(type: .create, challenge: "abc", rpId: origin.rpId, origin: origin)
        let der = try key.signature(for: ceremony.signedMessage).derRepresentation
        let spki = try #require(WireFormat.spki(x963PublicKey: key.publicKey.x963Representation))
        let verifier = try P256.Signing.PublicKey(derRepresentation: spki)
        let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
        #expect(verifier.isValidSignature(signature, for: ceremony.signedMessage))
        #expect(!verifier.isValidSignature(signature, for: ceremony.signedMessage + Data([0])))
    }
}

extension Data {
    init(hex: String) {
        var bytes: [UInt8] = []
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            bytes.append(UInt8(hex[index..<next], radix: 16) ?? 0)
            index = next
        }
        self.init(bytes)
    }
}
