import CryptoKit
import Foundation

/// The challenges the device key signs. Each is SHA-256 over an RFC 8785 canonical JSON array, as
/// base64url. The gate and the web app build the same bytes; the shared vectors in
/// `packages/schemas/vectors` keep the three in step.
enum ApprovalChallenge {
    struct Item: Equatable, Sendable {
        let payloadHash: String
        let intentId: String
        let nonce: String
    }

    /// One approval: `[payloadHash, intentId, nonce]`.
    static func single(_ item: Item) -> String {
        challenge(over: array([item.payloadHash, item.intentId, item.nonce].map(quoted)))
    }

    /// Several approvals at once: `["eido.approval-batch.v1", [[payloadHash, intentId, nonce], ...]]`,
    /// in the order shown. The leading tag keeps a batch signature and a single one apart.
    static func batch(_ items: [Item]) -> String {
        let each = items.map { array([$0.payloadHash, $0.intentId, $0.nonce].map(quoted)) }
        return challenge(over: array([quoted("eido.approval-batch.v1"), array(each)]))
    }

    /// A change to eido's own settings:
    /// `["eido.control.v1", purpose, target, id, payloadHash, nonce]`.
    static func control(purpose: String, target: String, id: String, payloadHash: String, nonce: String) -> String {
        challenge(over: array(["eido.control.v1", purpose, target, id, payloadHash, nonce].map(quoted)))
    }

    /// Lowercase hex SHA-256 of the text's UTF-8 bytes, the form of every `payloadHash`.
    static func hash(of payload: String) -> String {
        SHA256.hash(data: Data(payload.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func challenge(over text: String) -> String {
        Base64URL.encode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    private static func array(_ parts: [String]) -> String { "[" + parts.joined(separator: ",") + "]" }

    /// A JSON string as RFC 8785 writes it: the short escapes, `\u00xx` for the other control
    /// characters, and everything else as it is.
    static func quoted(_ text: String) -> String {
        var out = "\""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{09}": out += "\\t"
            case "\u{0A}": out += "\\n"
            case "\u{0C}": out += "\\f"
            case "\u{0D}": out += "\\r"
            case _ where scalar.value < 0x20: out += String(format: "\\u%04x", scalar.value)
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out + "\""
    }
}
