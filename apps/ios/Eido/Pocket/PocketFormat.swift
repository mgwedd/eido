import CryptoKit
import Foundation

/// Why the copy on this iPhone could not be made, opened or read.
enum PocketError: Error, Equatable, Sendable {
    /// Sealed for another iPhone, another generation or another name, or altered on the way.
    case notOurs
    /// Opened, but not what the format says it is.
    case unreadable
    /// Larger than anything eido makes.
    case tooLarge
    /// A file that the copy names is not here, or is not the one it names.
    case damaged
    /// The copy is not on, or nothing of it has arrived.
    case noCopy
    /// A part that the copy names has not arrived yet.
    case notHereYet
    /// It was sealed to a key that this iPhone no longer has, so nothing opens it any more.
    case keyLost
    /// It is older than the one that was opened here last.
    case older
    /// The Mac has not been reached for longer than the owner allows.
    case tooOld
    /// This iPhone's clock is behind the last time the Mac was reached.
    case clockBehind
    /// It was closed while it was being read.
    case closed
}

/// The names that tie each sealed text to one iPhone, one generation and one place, and the limits on
/// what is opened. The gate and core build the same strings (`packages/schemas/vectors`).
enum PocketFormat {
    static let version = 1

    enum Kind: String, Sendable { case manifest, part }

    static let manifestName = "manifest"

    /// Opened sizes. A few KB can unpack to gigabytes, so unpacking stops here.
    static let mostOpenPartBytes = 64 << 20
    static let mostOpenManifestBytes = 4 << 20
    /// Sealed sizes: what does not get smaller when it is packed, and what goes around it.
    static let mostPartBytes = mostOpenPartBytes + (1 << 20)
    static let mostManifestBytes = mostOpenManifestBytes + (1 << 20)
    static let mostWaitingBytes = 4 << 20
    static let mostIndexBytes = 4 << 20
    static let mostParts = 10_000

    static func grantInfo(credentialId: String, generation: Int) -> Data {
        Data("eido.pocket.v1|key|\(credentialId)|\(generation)".utf8)
    }

    static func waitingInfo(credentialId: String, generation: Int) -> Data {
        Data("eido.pocket.v1|waiting|\(credentialId)|\(generation)".utf8)
    }

    static func aad(_ kind: Kind, credentialId: String, generation: Int, name: String) -> Data {
        Data("eido.pocket.v1|\(kind.rawValue)|\(credentialId)|\(generation)|\(name)".utf8)
    }

    /// Opens a file sealed as `nonce (12) || ciphertext || tag (16)` and unpacks it.
    static func open(_ sealed: Data, key: SymmetricKey, aad: Data, limit: Int) throws -> Data {
        guard let box = try? AES.GCM.SealedBox(combined: sealed),
              var padded = try? AES.GCM.open(box, using: key, authenticating: aad)
        else { throw PocketError.notOurs }
        defer { padded.resetBytes(in: padded.startIndex..<padded.endIndex) }
        return try Inflate.raw(try packed(in: padded), limit: limit)
    }

    /// Takes off what hides a file's size: four bytes with the length of the packed text, big-endian,
    /// in front of it, and zeros after it.
    static func packed(in padded: Data) throws -> Data {
        guard padded.count > 4 else { throw PocketError.unreadable }
        let length = padded.prefix(4).reduce(0) { $0 << 8 | Int($1) }
        let text = padded.dropFirst(4)
        guard length > 0, length <= text.count else { throw PocketError.unreadable }
        return text.prefix(length)
    }

    static func sha256(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func isSHA256(_ text: String) -> Bool {
        text.utf8.count == 64 && text.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
    }
}

/// One sealed file of the copy, by the hash of its sealed bytes (`CorePocketBlob`).
struct PocketBlob: Codable, Hashable, Sendable {
    let sha256: String
    let bytes: Int
}

/// The sealed files of this iPhone's copy (`CorePocketIndex`). It names nothing that is in them.
struct PocketIndex: Codable, Equatable, Sendable {
    let format: Int
    let credentialId: String
    let generation: Int
    let seq: Int
    let builtAt: String
    let manifest: PocketBlob
    let waiting: PocketBlob?
    let parts: [PocketBlob]

    /// What the copy holds and what waits. With these two it opens, whatever parts are still to come.
    var lists: [PocketBlob] { [manifest] + [waiting].compactMap { $0 } }

    var files: [PocketBlob] {
        var seen: Set<String> = []
        return (lists + parts).filter { seen.insert($0.sha256).inserted }
    }

    var bytes: Int { files.reduce(0) { $0 + $1.bytes } }

    /// Whether every name and size in it is one eido makes. The hashes become file names here.
    var isSound: Bool {
        func fits(_ blob: PocketBlob, _ limit: Int) -> Bool {
            PocketFormat.isSHA256(blob.sha256) && blob.bytes > 0 && blob.bytes <= limit
        }
        return format == PocketFormat.version && generation > 0 && seq > 0
            && ISODate.parse(builtAt) != nil && parts.count <= PocketFormat.mostParts
            && fits(manifest, PocketFormat.mostManifestBytes)
            && (waiting.map { fits($0, PocketFormat.mostWaitingBytes) } ?? true)
            && parts.allSatisfy { fits($0, PocketFormat.mostPartBytes) }
    }
}

/// What the gate seals to this iPhone when its copy is turned on (`PocketGrant`).
struct PocketGrant: Decodable, Sendable {
    let key: Data
    let ticket: Data

    private enum CodingKeys: String, CodingKey { case key, ticket }

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        guard let key = Base64URL.decode(try fields.decode(String.self, forKey: .key)), key.count == 32,
              let ticket = Base64URL.decode(try fields.decode(String.self, forKey: .ticket)), ticket.count == 32
        else { throw PocketError.unreadable }
        self.key = key
        self.ticket = ticket
    }

    /// Opens a grant with the copy key, for this iPhone's credential and one generation.
    static func open(
        _ sealed: Data, credentialId: String, generation: Int, with opener: any PocketOpener
    ) throws -> PocketGrant {
        let text = try opener.open(
            sealed, info: PocketFormat.grantInfo(credentialId: credentialId, generation: generation))
        guard let grant = try? JSONDecoder().decode(PocketGrant.self, from: text) else { throw PocketError.unreadable }
        return grant
    }
}

/// The parts of the owner's life a copy can hold. A name from a newer eido is kept as it is.
struct PocketArea: RawRepresentable, Codable, Hashable, Sendable {
    let rawValue: String

    static let email = PocketArea(rawValue: "email")
    static let texts = PocketArea(rawValue: "texts")
    static let money = PocketArea(rawValue: "money")
    static let docs = PocketArea(rawValue: "docs")
    static let calendar = PocketArea(rawValue: "calendar")
    static let todos = PocketArea(rawValue: "todos")
}

/// What a copy holds (`PocketManifest`).
struct PocketManifest: Decodable, Equatable, Sendable {
    struct Area: Decodable, Equatable, Identifiable, Sendable {
        let area: PocketArea
        let items: Int
        let from: String?
        let to: String?
        /// The owner's rules leave some of this area out.
        let left: Bool?

        var id: PocketArea { area }
        var leavesSomeOut: Bool { left ?? false }
    }

    struct Part: Decodable, Equatable, Sendable {
        let sha256: String
        let name: String
        let area: PocketArea
        /// `2026-12`, or `undated`.
        let month: String
        let items: Int
    }

    let format: Int
    let generation: Int
    let seq: Int
    let builtAt: String
    let areas: [Area]
    let parts: [Part]

    /// Whether it is the list of `index`, for that copy. Its parts are looked up by name, so no two
    /// share one, and each lies in the area and month that its name says.
    func isSound(for index: PocketIndex) -> Bool {
        format == PocketFormat.version && generation == index.generation && seq == index.seq
            && parts.count <= PocketFormat.mostParts && Set(parts.map(\.name)).count == parts.count
            && parts.allSatisfy { part in
                let place = "\(part.area.rawValue)/\(part.month)"
                return PocketFormat.isSHA256(part.sha256) && (part.name == place || part.name.hasPrefix(place + "/"))
            }
    }
}
