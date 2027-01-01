import Foundation
import Testing

@testable import Eido

/// The vectors the gate and the web app are tested with (`packages/schemas/vectors`), copied into
/// the test bundle as they are.
private enum Vectors {
    static func load<Body: Decodable>(_ name: String, as type: Body.Type) throws -> Body {
        let url = try #require(Bundle(for: BundleMarker.self).url(forResource: name, withExtension: "json"))
        return try JSONDecoder().decode(Body.self, from: Data(contentsOf: url))
    }
    private final class BundleMarker {}
}

struct ApprovalChallengeTests {
    private struct Single: Decodable {
        struct Vector: Decodable {
            let id, payloadHash, intentId, nonce, challenge: String
        }
        let vectors: [Vector]
    }

    private struct Batch: Decodable {
        struct Vector: Decodable {
            struct Item: Decodable { let payloadHash, intentId, nonce: String }
            let id, challenge: String
            let items: [Item]
        }
        let vectors: [Vector]
    }

    @Test("one approval's challenge is the one the gate builds")
    func single() throws {
        for vector in try Vectors.load("approval-challenge-vectors", as: Single.self).vectors {
            let item = ApprovalChallenge.Item(
                payloadHash: vector.payloadHash, intentId: vector.intentId, nonce: vector.nonce)
            #expect(ApprovalChallenge.single(item) == vector.challenge, "\(vector.id)")
        }
    }

    @Test("a batch's challenge is the one the gate builds")
    func batch() throws {
        for vector in try Vectors.load("approval-batch-challenge-vectors", as: Batch.self).vectors {
            let items = vector.items.map {
                ApprovalChallenge.Item(payloadHash: $0.payloadHash, intentId: $0.intentId, nonce: $0.nonce)
            }
            #expect(ApprovalChallenge.batch(items) == vector.challenge, "\(vector.id)")
        }
    }

    @Test("a settings change is hashed over the tagged array the gate signs")
    func control() {
        // printf '["eido.control.v1","policy.set","t","i","h","n"]' | openssl dgst -sha256 -binary | base64url
        #expect(ApprovalChallenge.control(purpose: "policy.set", target: "t", id: "i", payloadHash: "h", nonce: "n")
            == "-EvpaEnRVWVCcKN_9kgHN5YT2Ko6K4OQV6lzzZiXS9A")
    }

    @Test("strings are quoted as RFC 8785 writes them")
    func quoting() {
        #expect(ApprovalChallenge.quoted("a\"b\\c/\n\t\r\u{08}\u{0C}\u{01}é€😀\u{7F}\u{2028}")
            == "\"a\\\"b\\\\c/\\n\\t\\r\\b\\f\\u0001é€😀\u{7F}\u{2028}\"")
    }

    @Test("a payload's hash is lowercase hex SHA-256 of its bytes")
    func hash() {
        #expect(ApprovalChallenge.hash(of: "{\"a\":\"é\"}")
            == "b3a092a6af48807fa9482b2ee140105575daa26d5b24b3c0e60a7e2dee6683b1")
    }
}
