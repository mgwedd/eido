import CryptoKit
import Foundation
import SQLite3
import Testing

@testable import Eido

/// The copy as the gate and core seal it, opened here: the shared vectors hold the three together.
struct PocketVectorsTests {
    private let vectors: PocketVectors
    private let now = Date(timeIntervalSince1970: 1_798_200_000)

    init() throws { vectors = try PocketVectors.load() }

    @Test("CryptoKit opens the message published with RFC 9180")
    func publishedVector() throws {
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: PocketVectors.hex(vectors.hpke.recipientPrivateKey))
        var recipient = try HPKE.Recipient(
            privateKey: key, ciphersuite: PocketSeal.suite, info: PocketVectors.hex(vectors.hpke.info),
            encapsulatedKey: PocketVectors.hex(vectors.hpke.enc))
        let opened = try recipient.open(
            PocketVectors.hex(vectors.hpke.ciphertext), authenticating: PocketVectors.hex(vectors.hpke.aad))
        #expect(opened == (try PocketVectors.hex(vectors.hpke.plaintext)))
    }

    @Test("the grant opens for this iPhone and this generation, and for no other")
    func grant() async throws {
        let opener = try await vectors.key().unlock(reason: "")
        let sealed = try vectors.bytes(vectors.grant.sealed)
        let device = vectors.device
        let grant = try PocketGrant.open(
            sealed, credentialId: device.credentialId, generation: device.generation, with: opener)
        #expect(grant.key == (try vectors.bytes("U3RXbaMIa6lapzaZ5by-BCfP-2KOC2hEh8BKi6U8dF8")))
        #expect(grant.ticket == (try vectors.bytes("hQPm3wR6KV41TwMKSu5WZYJyChCITHw04AJpQYdTIxg")))
        #expect(throws: PocketError.notOurs) {
            try PocketGrant.open(sealed, credentialId: device.credentialId, generation: 4, with: opener)
        }
        #expect(throws: PocketError.notOurs) {
            try PocketGrant.open(sealed, credentialId: "another", generation: 3, with: opener)
        }
        #expect(throws: PocketError.notOurs) {
            try PocketGrant.open(sealed.dropLast(), credentialId: device.credentialId, generation: 3, with: opener)
        }
        let other = try await SoftwarePocketKey(P256.KeyAgreement.PrivateKey()).unlock(reason: "")
        #expect(throws: PocketError.notOurs) {
            try PocketGrant.open(sealed, credentialId: device.credentialId, generation: 3, with: other)
        }
        opener.close()
        #expect(throws: PocketError.closed) {
            try PocketGrant.open(sealed, credentialId: device.credentialId, generation: 3, with: opener)
        }
    }

    @Test("a file opens only under its own kind, name, iPhone and generation, and only whole")
    func files() throws {
        let key = try vectors.contentKey()
        let sealed = try vectors.bytes(vectors.manifest.sealed)
        let id = vectors.device.credentialId
        func open(_ data: Data, _ kind: PocketFormat.Kind, _ id: String, _ generation: Int, _ name: String) throws -> Data {
            try PocketFormat.open(
                data, key: key, aad: PocketFormat.aad(kind, credentialId: id, generation: generation, name: name),
                limit: 1 << 20)
        }
        #expect(String(decoding: try open(sealed, .manifest, id, 3, "manifest"), as: UTF8.self) == vectors.manifest.plaintext)
        #expect(throws: PocketError.notOurs) { try open(sealed, .part, id, 3, "manifest") }
        #expect(throws: PocketError.notOurs) { try open(sealed, .manifest, "another", 3, "manifest") }
        #expect(throws: PocketError.notOurs) { try open(sealed, .manifest, id, 2, "manifest") }
        #expect(throws: PocketError.notOurs) { try open(sealed, .manifest, id, 3, "email/2026-12") }
        #expect(throws: PocketError.notOurs) { try open(sealed.dropLast(), .manifest, id, 3, "manifest") }
        #expect(throws: PocketError.notOurs) { try open(sealed.prefix(20), .manifest, id, 3, "manifest") }
        var altered = sealed
        altered[40] ^= 1
        #expect(throws: PocketError.notOurs) { try open(altered, .manifest, id, 3, "manifest") }
        // A part under the name of another: core never made it so.
        let part = try vectors.bytes(vectors.part.sealed)
        #expect(throws: PocketError.notOurs) { try open(part, .part, id, 3, "email/2026-11") }
        #expect(throws: PocketError.tooLarge) {
            try PocketFormat.open(
                part, key: key, aad: PocketFormat.aad(.part, credentialId: id, generation: 3, name: "email/2026-12"),
                limit: 40_959)
        }
    }

    @Test("a few bytes that unpack to more than the limit are refused, and so is a text cut short")
    func unpacking() throws {
        let zeros = try (Data(repeating: 0, count: 4 << 20) as NSData).compressed(using: .zlib) as Data
        #expect(throws: PocketError.tooLarge) { try Inflate.raw(zeros, limit: 1 << 20) }
        #expect(try Inflate.raw(zeros, limit: 4 << 20).count == 4 << 20)
        #expect(throws: PocketError.unreadable) { try Inflate.raw(zeros.prefix(zeros.count / 2), limit: 4 << 20) }
        #expect(throws: PocketError.unreadable) { try Inflate.raw(Data(), limit: 10) }
    }

    @Test("the length in front of a packed text says where it ends, and one that can't be true is refused")
    func padding() throws {
        #expect(try PocketFormat.packed(in: Data([0, 0, 0, 2, 7, 8, 0, 0])) == Data([7, 8]))
        #expect(try PocketFormat.packed(in: Data([0, 0, 0, 2, 7, 8])) == Data([7, 8]))
        for bad in [[0, 0, 0, 3, 7, 8], [0, 0, 0, 0, 7, 8], [255, 255, 255, 255, 7, 8], [0, 0, 0, 2], []] as [[UInt8]] {
            #expect(throws: PocketError.unreadable, "\(bad)") { try PocketFormat.packed(in: Data(bad)) }
        }
    }

    private func database() throws -> PocketDatabase {
        let file = try PocketFormat.open(
            vectors.bytes(vectors.part.sealed), key: vectors.contentKey(),
            aad: PocketFormat.aad(
                .part, credentialId: vectors.device.credentialId, generation: 3, name: "email/2026-12"),
            limit: 1 << 20)
        return try PocketDatabase(file, name: "email/2026-12")
    }

    private func found(_ query: String, in database: PocketDatabase) throws -> [String] {
        var found: [String] = []
        try database.rows(
            "SELECT i.ref FROM items_fts JOIN items i ON i.id = items_fts.rowid WHERE items_fts MATCH ?1 ORDER BY i.id",
            [.text(query)]
        ) { found.append($0.text(0) ?? "") }
        return found
    }

    @Test("the system's SQLite reads a part from memory and searches it")
    func partFromMemory() throws {
        let database = try database()
        var titles: [String?] = []
        try database.rows("SELECT title FROM items ORDER BY id") { titles.append($0.text(0)) }
        #expect(titles == ["Kitchen tap", "Re: Kitchen tap", "Your results are in"])
        #expect(try found("\"tap\"", in: database) == ["m-1", "m-2"])
        // The index folds case and takes off accents, and keeps "ß" as it is.
        #expect(try found("\"GRUßE\"", in: database) == ["m-2"])
        #expect(try found("\"grüße\"", in: database) == ["m-2"])
        #expect(try found("\"grusse\"", in: database) == [])
    }

    @Test("either spelling of ß finds the other, and nothing typed is read as a query", arguments: [
        ("tap", ["m-1", "m-2"]), ("Grüße", ["m-2"]), ("gruße", ["m-2"]), ("grusse", ["m-2"]), ("GRUSSE sam", ["m-2"]),
        ("thurs", ["m-1", "m-2"]), ("thurs tap", []), ("thursday ta", ["m-1", "m-2"]), ("tap OR results", []),
        ("title:tap", []), ("tap\"", ["m-1", "m-2"]), ("-tap", ["m-1", "m-2"]), ("\"", nil), ("  ", nil), ("— *", nil),
    ] as [(String, [String]?)])
    func queries(typed: String, expected: [String]?) throws {
        let query = PocketQuery.match(typed)
        guard let expected else {
            #expect(query == nil)
            return
        }
        #expect(try found(try #require(query), in: try database()) == expected)
    }

    @Test("a part under another name is refused, and so is one that holds more than it should")
    func strangeParts() throws {
        let items = [PocketTestItem(ref: "m-1", title: "One")]
        let good = try PocketPress.database(name: "email/2026-12", items: items)
        #expect((try? PocketDatabase(good, name: "email/2026-12")) != nil)
        #expect(throws: PocketError.unreadable) { try PocketDatabase(good, name: "email/2026-11") }
        for extra in [
            "CREATE VIEW v AS SELECT * FROM items;", "CREATE TRIGGER t AFTER INSERT ON items BEGIN SELECT 1; END;",
            "CREATE TABLE more (a);", "UPDATE meta SET value = '2' WHERE key = 'format';",
            "CREATE INDEX more ON items(ref);", "DROP INDEX items_at;", "ALTER TABLE items ADD COLUMN more TEXT;",
            "DROP TABLE items_fts; CREATE VIRTUAL TABLE items_fts USING fts5(title, who, body, tokenize='ascii');",
        ] {
            let bad = try PocketPress.database(name: "email/2026-12", items: items, extra: extra)
            #expect(throws: PocketError.unreadable, "\(extra)") { try PocketDatabase(bad, name: "email/2026-12") }
        }
        // A page of the search index is overwritten: the schema and the rows still read well.
        var torn = good
        torn.replaceSubrange((8 * 4096)..<(9 * 4096), with: Data(repeating: 0xEE, count: 4096))
        #expect(throws: PocketError.unreadable) { try PocketDatabase(torn, name: "email/2026-12") }
        #expect(throws: PocketError.unreadable) { try PocketDatabase(good.prefix(good.count / 2), name: "email/2026-12") }
        #expect(throws: PocketError.unreadable) { try PocketDatabase(Data("no".utf8), name: "email/2026-12") }
        #expect(throws: PocketError.unreadable) { try PocketDatabase(Data(), name: "email/2026-12") }
    }

    @Test("an opened part takes reads and nothing else", arguments: [
        "DELETE FROM items", "UPDATE items SET title = 'x'", "INSERT INTO items_fts(items_fts) VALUES ('optimize')",
        "ATTACH ':memory:' AS other", "CREATE TEMP TABLE t (a)", "PRAGMA writable_schema=ON",
        "SELECT load_extension('x')", "SELECT randomblob(10)",
    ])
    func readOnly(sql: String) throws {
        let database = try database()
        #expect(throws: PocketError.unreadable) { try database.rows(sql) { _ in } }
    }

    @Test("the vectors' copy opens as a library: what it holds, a search, a message with its thread, what waits")
    func library() async throws {
        let store = try await vectors.store(at: now)
        let library = try await PocketLibrary.open(from: store, with: vectors.key().unlock(reason: ""), at: now)
        #expect(library.contents.builtAt == ISODate.parse("2026-12-24T12:00:00Z"))
        #expect(library.contents.areas.map(\.area) == [.email])
        #expect(library.contents.areas[0].leavesSomeOut)
        #expect(library.months(of: .email) == [PocketLibrary.Month(month: "2026-12", items: 3)])

        var hits: [PocketHit] = []
        for try await found in library.search("tap") { hits += found.hits }
        #expect(hits.map(\.row.ref) == ["m-2", "m-1"])
        #expect(hits[1].excerpt.filter(\.isMatch).map(\.text) == ["tap"])

        let found = try await library.rows(of: .email, in: "2026-12")
        #expect(found.missing == 0)
        let rows = found.rows
        #expect(rows.map(\.ref) == ["m-3", "m-2", "m-1"])
        #expect(rows[0].shown == .about)
        #expect(rows[0].opening == nil)
        #expect(rows[1].facts["fromMe"] == true)
        #expect(try await library.item(rows[0].id).body == nil)

        var thread: [PocketItem] = []
        for try await piece in library.thread(of: rows[1]) { thread += piece }
        #expect(thread.map(\.row.ref) == ["m-1", "m-2"])
        #expect(try await library.newest(inThreadOf: rows[2])?.ref == "m-2")
        #expect(thread[0].body == "We can come on Thursday at ten to fix the tap.\nThe visit costs $95.")

        let waiting = try #require(try await library.waiting())
        #expect(waiting.items.isEmpty)
        #expect(waiting.at == ISODate.parse("2026-12-24T12:00:00Z"))
        #expect(waiting.leftOut == 0)
        await library.close()
        await #expect(throws: PocketError.closed) { try await library.rows(of: .email, in: "2026-12") }
        await #expect(throws: PocketError.closed) { try await library.waiting() }
    }
}
