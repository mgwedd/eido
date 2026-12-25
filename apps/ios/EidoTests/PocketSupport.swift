import CryptoKit
import Foundation
import SQLite3
import Testing

@testable import Eido

/// The vectors the gate and core are tested with (`packages/schemas/vectors/pocket-vectors.json`).
struct PocketVectors: Decodable {
    struct RFC: Decodable {
        let info, recipientPrivateKey, enc, aad, plaintext, ciphertext: String
    }
    struct Device: Decodable {
        let privateKey, publicKey, credentialId: String
        let generation: Int
    }
    struct Sealed: Decodable { let info, plaintext, sealed: String }
    struct File: Decodable {
        let name, sealed, sha256: String
        let plaintext: String?
    }

    let hpke: RFC
    let device: Device
    let grant, waiting: Sealed
    let manifest, part: File

    private final class BundleMarker {}

    static func load() throws -> PocketVectors {
        let url = try #require(Bundle(for: BundleMarker.self).url(forResource: "pocket-vectors", withExtension: "json"))
        return try JSONDecoder().decode(PocketVectors.self, from: Data(contentsOf: url))
    }

    func bytes(_ text: String) throws -> Data { try #require(independentBase64URLDecode(text)) }

    static func hex(_ text: String) throws -> Data {
        var bytes = Data()
        var rest = Substring(text)
        while !rest.isEmpty {
            bytes.append(try #require(UInt8(rest.prefix(2), radix: 16)))
            rest = rest.dropFirst(2)
        }
        return bytes
    }

    /// The vectors' iPhone, in software.
    func key() throws -> SoftwarePocketKey {
        SoftwarePocketKey(try P256.KeyAgreement.PrivateKey(rawRepresentation: bytes(device.privateKey)))
    }

    /// The content key inside the grant, read here without the app's code.
    func contentKey() throws -> SymmetricKey {
        let fields = try JSONSerialization.jsonObject(with: Data(grant.plaintext.utf8)) as? [String: String]
        return SymmetricKey(data: try bytes(try #require(fields?["key"])))
    }

    /// A store that holds the vectors' copy, collected and whole.
    func store(at now: Date) async throws -> PocketStore {
        let store = PocketStore.temporary()
        try await store.adopt(
            PocketOffer(
                credentialId: device.credentialId, generation: device.generation, maxAgeDays: 30,
                sealed: bytes(grant.sealed)),
            ticket: Data(repeating: 7, count: 32), at: now)
        let files = try [manifest.sealed, waiting.sealed, part.sealed].map(bytes)
        let blobs = files.map { PocketBlob(sha256: independentSHA256($0), bytes: $0.count) }
        let index = PocketIndex(
            format: 1, credentialId: device.credentialId, generation: device.generation, seq: 12,
            builtAt: "2026-12-24T12:00:00.000Z", manifest: blobs[0], waiting: blobs[1], parts: [blobs[2]])
        #expect(try await store.begin(index) == blobs)
        for (blob, file) in zip(blobs, files) {
            #expect(try await store.add(file, to: blob, at: 0, generation: device.generation))
        }
        return store
    }
}

func independentSHA256(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// The ticket's place in the keychain, in memory.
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

extension PocketStore {
    /// A store of its own in the temporary folder.
    static func temporary() -> PocketStore {
        PocketStore(
            folder: FileManager.default.temporaryDirectory.appending(path: "pocket-\(UUID().uuidString)"),
            ticket: MemorySecret())
    }

    /// The names of the sealed files on disk.
    nonisolated var filesOnDisk: Set<String> {
        Set((try? FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "files").path)) ?? [])
    }
}

/// A key of the Secure Enclave in software. It opens and refuses as the real one does, and counts how
/// often the owner would have looked at the iPhone.
final class SoftwarePocketKey: PocketKey, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?
    private var failure: DeviceKeyError?
    private var unlocked = 0
    private var hasChangedFace = false

    init(_ key: P256.KeyAgreement.PrivateKey? = nil) { self.key = key }

    var unlocks: Int { lock.withLock { unlocked } }
    func failNextUnlock(with error: DeviceKeyError) { lock.withLock { failure = error } }
    /// Face ID was set up anew: the key is still there, and nothing opens with it.
    func changeFace() { lock.withLock { hasChangedFace = true } }

    func hasKey() -> Bool { lock.withLock { key != nil && !hasChangedFace } }

    func createKey() async throws -> Data {
        let fresh = P256.KeyAgreement.PrivateKey()
        lock.withLock {
            key = fresh
            hasChangedFace = false
        }
        return fresh.publicKey.x963Representation
    }

    func publicKey() throws -> Data {
        guard let key = lock.withLock({ key }) else { throw DeviceKeyError.keyMissing }
        return key.publicKey.x963Representation
    }

    func unlock(reason: String) async throws -> any PocketOpener {
        try lock.withLock {
            if let failure {
                self.failure = nil
                throw failure
            }
            guard let key, !hasChangedFace else { throw DeviceKeyError.keyMissing }
            unlocked += 1
            return SoftwareOpener(key: key)
        }
    }

    func deleteKey() { lock.withLock { key = nil } }
}

private final class SoftwareOpener: PocketOpener, @unchecked Sendable {
    private let lock = NSLock()
    private var key: P256.KeyAgreement.PrivateKey?

    init(key: P256.KeyAgreement.PrivateKey) { self.key = key }

    func open(_ sealed: Data, info: Data) throws -> Data {
        guard let key = lock.withLock({ key }) else { throw PocketError.closed }
        return try PocketSeal.open(sealed, info: info, with: key)
    }

    func close() { lock.withLock { key = nil } }
}

/// A clock a test moves.
final class PocketClock: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Date

    init(_ time: Date) { self.time = time }
    var now: Date { lock.withLock { time } }
    func move(by seconds: TimeInterval) { lock.withLock { time.addTimeInterval(seconds) } }
    func set(_ next: Date) { lock.withLock { time = next } }
}

/// One item of a made-up part, in the columns of the format.
struct PocketTestItem {
    var ref: String
    var at: String?
    var ends: String?
    var title: String?
    var who: String?
    var body: String?
    var thread: String?
    var shown = "every"
    var source = "gmail"
    var facts = "{}"
}

/// Builds the files of a copy the way the format says, without the app's code.
enum PocketPress {
    static let schema = """
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE items (
          id INTEGER PRIMARY KEY, area TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
          at TEXT, ends TEXT, title TEXT, who TEXT, body TEXT, thread TEXT,
          shown TEXT NOT NULL CHECK (shown IN ('every','about','who','count')), facts TEXT NOT NULL);
        CREATE INDEX items_at ON items(at); CREATE INDEX items_thread ON items(thread);
        CREATE VIRTUAL TABLE items_fts USING fts5(title, who, body, content='items', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
        """

    /// A part as a SQLite file. `extra` is SQL that a part should not have.
    static func database(name: String, items: [PocketTestItem], extra: String = "") throws -> Data {
        var opened: OpaquePointer?
        try #require(sqlite3_open(":memory:", &opened) == SQLITE_OK)
        let db = try #require(opened)
        defer { sqlite3_close(db) }
        func text(_ value: String?) -> String {
            value.map { "'" + $0.replacingOccurrences(of: "'", with: "''") + "'" } ?? "NULL"
        }
        let area = name.split(separator: "/")[0]
        var sql = schema + "INSERT INTO meta VALUES ('format', '1'), ('name', \(text(name)));"
        for item in items {
            let values = [
                item.at, item.ends, item.title, item.who, item.body, item.thread, item.shown, item.facts,
            ].map(text).joined(separator: ", ")
            sql += """
                INSERT INTO items (area, source, ref, at, ends, title, who, body, thread, shown, facts) \
                VALUES ('\(area)', \(text(item.source)), \(text(item.ref)), \(values));
                """
        }
        sql += "INSERT INTO items_fts(items_fts) VALUES ('rebuild');" + extra
        var problem: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &problem) == SQLITE_OK else {
            Issue.record("\(problem.map { String(cString: $0) } ?? "no reason")")
            return Data()
        }
        var size: Int64 = 0
        let bytes = try #require(sqlite3_serialize(db, "main", &size, 0))
        defer { sqlite3_free(bytes) }
        return Data(bytes: bytes, count: Int(size))
    }

    /// Raw DEFLATE with its length in front and zeros after it, up to a step of 64 KB, then AES-256-GCM
    /// with the nonce in front.
    static func seal(_ data: Data, key: SymmetricKey, aad: String) throws -> Data {
        let packed = try (data as NSData).compressed(using: .zlib) as Data
        var padded = withUnsafeBytes(of: UInt32(packed.count).bigEndian) { Data($0) } + packed
        padded.append(Data(count: (65_536 - padded.count % 65_536) % 65_536))
        return try #require(AES.GCM.seal(padded, using: key, authenticating: Data(aad.utf8)).combined)
    }

    static func hpke(_ text: String, info: String, to point: Data) throws -> Data {
        var sender = try HPKE.Sender(
            recipientKey: P256.KeyAgreement.PublicKey(x963Representation: point),
            ciphersuite: .P256_SHA256_AES_GCM_256, info: Data(info.utf8))
        let sealed = try sender.seal(Data(text.utf8))
        return sender.encapsulatedKey + sealed
    }
}
