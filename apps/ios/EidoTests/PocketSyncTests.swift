import CryptoKit
import Foundation
import Testing

@testable import Eido

/// What comes from the Mac, what goes, and what never does.
@MainActor
struct PocketSyncTests {
    static let tap = PocketTestItem(
        ref: "m-1", at: "2026-12-03T15:04:00.000Z", title: "Kitchen tap", who: "Ortiz", body: "Thursday at ten")
    static let lease = PocketTestItem(ref: "m-2", at: "2026-11-03T15:04:00.000Z", title: "The lease", who: "Ada")
    static let december: PocketMac.Part = ("email/2026-12", [tap])
    static let november: PocketMac.Part = ("email/2026-11", [lease])

    @Test("a copy that is turned on is collected, opens with one Face ID and reads as it was made")
    func whole() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december, Self.november])
        #expect(phone.pocket.outcome == .whole(isNew: true))
        #expect(phone.pocket.missing == 0)
        #expect(phone.key.unlocks == 1)
        try await phone.pocket.open()
        #expect(phone.key.unlocks == 2)
        let library = try #require(phone.pocket.library)
        #expect(library.months(of: .email).map(\.month) == ["2026-12", "2026-11"])
        #expect(try await library.rows(of: .email, in: "2026-11").rows.map(\.title) == ["The lease"])
        #expect(await phone.pocket.collect() == .whole(isNew: false))
        // The ticket is all that goes along: no session, which would work for more than sealed files.
        let fetches = phone.mac.requests.filter { $0.url?.path.contains("/api/core/pocket/") == true }
        #expect(fetches.allSatisfy { !$0.httpShouldHandleCookies })
    }

    @Test("a connection that breaks loses nothing: the next visit goes on from there, or takes the file whole")
    func resumed() async throws {
        for sendsWholeFiles in [false, true] {
            let phone = try PocketPhone()
            let copy = phone.mac.turnOn(point: try await phone.key.createKey())
            let hashes = try phone.mac.publish([Self.december], seq: 20)
            phone.mac.breakOff(hashes[0], after: 40_000)
            try await phone.pocket.store.adopt(phone.mac.offer(copy), ticket: copy.ticket, at: PocketPhone.start)
            #expect(await phone.pocket.collect() == .failed)
            // Its list is here, so it opens and says what is still to come.
            #expect(phone.pocket.standing == .on)
            #expect(phone.pocket.missing == 1)
            try await phone.pocket.open()
            #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12") == PocketRows(rows: [], missing: 1))

            phone.mac.breakOff(hashes[0], after: nil)
            if sendsWholeFiles { phone.mac.sendWholeFiles() }
            #expect(await phone.pocket.collect() == .whole(isNew: true))
            let ranges = phone.mac.requests.filter { $0.url?.path.hasSuffix(hashes[0]) == true }
                .map { $0.value(forHTTPHeaderField: "Range")?.split(separator: "-").first }
            #expect(ranges == ["bytes=0", "bytes=40000", "bytes=40000"])
            #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12").rows.map(\.ref) == ["m-1"])
        }
    }

    @Test("a part that left the copy goes at once, before anything newer has come")
    func partsLeave() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december, Self.november])
        #expect(phone.files.count == 4)
        let old = try #require(await phone.pocket.store.index())
        let hashes = try phone.mac.publish([Self.december], seq: 21)
        // Not even the new list arrives.
        phone.mac.before { path in if path.contains("/blobs/") { phone.mac.set(.offline) } }
        #expect(await phone.pocket.collect() == .offline)
        #expect(phone.files == Set(old.lists.map(\.sha256)))
        #expect(!phone.files.contains(hashes[0]))

        phone.mac.before { _ in }
        phone.mac.set(.usual)
        #expect(await phone.pocket.collect() == .whole(isNew: true))
        let new = try #require(await phone.pocket.store.index())
        #expect(new.seq == 21)
        #expect(phone.files == Set(new.files.map(\.sha256)))
    }

    @Test("a newer copy takes the place of the open one without another Face ID")
    func renewed() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december, Self.november])
        try await phone.pocket.open()
        let earlier = try #require(phone.pocket.library)
        let unlocks = phone.key.unlocks
        try phone.mac.publish([Self.december], seq: 21)
        await phone.pocket.collect()
        #expect(phone.pocket.library?.months(of: .email).map(\.month) == ["2026-12"])
        #expect(phone.key.unlocks == unlocks)
        await #expect(throws: PocketError.closed) { try await earlier.rows(of: .email, in: "2026-11") }
    }

    @Test("an older copy is not taken from the Mac, and an older list put back here does not open")
    func older() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        try phone.mac.publish([Self.november], seq: 19)
        #expect(await phone.pocket.collect() == .older)
        try await phone.pocket.open()
        #expect(phone.pocket.library?.months(of: .email).map(\.month) == ["2026-12"])

        let vectors = try PocketVectors.load()
        let store = try await vectors.store(at: PocketPhone.start)
        let opener = try await vectors.key().unlock(reason: "")
        try await store.admit(seq: 13, generation: vectors.device.generation)
        await #expect(throws: PocketError.older) {
            try await PocketLibrary.open(from: store, with: opener, at: PocketPhone.start)
        }
    }

    @Test("a part in the place of another is not read, and one damaged here is fetched again")
    func swappedAndDamaged() async throws {
        let phone = try PocketPhone()
        let copy = phone.mac.turnOn(point: try await phone.key.createKey())
        try phone.mac.publish([Self.december, Self.november], seq: 20, swapped: true)
        try await phone.pocket.store.adopt(phone.mac.offer(copy), ticket: copy.ticket, at: PocketPhone.start)
        await phone.pocket.collect()
        try await phone.pocket.open()
        #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12") == PocketRows(rows: [], missing: 1))

        let hashes = try phone.mac.publish([Self.december, Self.november], seq: 21)
        await phone.pocket.collect()
        let file = phone.pocket.store.folder.appending(path: "files/\(hashes[0])")
        var bytes = try Data(contentsOf: file)
        bytes[bytes.count / 2] ^= 1
        try bytes.write(to: file)
        #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12").missing == 1)
        #expect(await phone.pocket.collect() == .whole(isNew: true))
        #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12").rows.map(\.ref) == ["m-1"])
    }

    // MARK: - What erases it

    @Test("the end of its ticket erases the copy, with its key and its ticket")
    func turnedOffOnMac() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        try await phone.pocket.open()
        phone.mac.turnOff()
        #expect(await phone.pocket.collect() == .turnedOff)
        #expect(phone.pocket.standing == .off(end: .turnedOffOnMac))
        #expect(phone.pocket.library == nil)
        #expect(phone.files.isEmpty)
        #expect(!phone.hasTicket)
        #expect(phone.pocket.record.copy == nil)
        await phone.pocket.endSeen()
        #expect(phone.pocket.standing == .off(end: nil))
    }

    @Test("no other answer erases anything", arguments: [
        (.refusing(401, "unauthenticated"), .unknownTicket), (.refusing(403, "forbidden"), .failed),
        (.refusing(503, "busy"), .busy), (.refusing(410, "gone"), .failed), (.offline, .offline),
        (.offForAnother, .failed), (.offWithoutTicket, .failed), (.refusing(500, "internal"), .failed),
    ] as [(PocketMac.Mood, PocketOutcome)])
    func kept(mood: PocketMac.Mood, outcome: PocketOutcome) async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        let files = phone.files
        phone.mac.set(mood)
        await phone.pocket.meet(phone.session)
        #expect(phone.pocket.outcome == outcome)
        #expect(phone.pocket.standing == .on)
        #expect(phone.files == files)
        try await phone.pocket.open()
        #expect(try await phone.pocket.library?.rows(of: .email, in: "2026-12").rows.map(\.ref) == ["m-1"])
    }

    @Test("a session that is over says nothing about the copy, and the gate's own off does")
    func gateSaysOff() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        phone.mac.endSession()
        await phone.pocket.meet(phone.session)
        #expect(phone.pocket.standing == .on)

        let other = try PocketPhone()
        try await other.turnOn([Self.december])
        other.mac.turnOff()
        // Core still answers as before, so it is the gate that ends it.
        other.mac.before { path in other.mac.set(path.contains("/api/core/") ? .refusing(503, "busy") : .usual) }
        await other.pocket.meet(other.session)
        #expect(other.pocket.standing == .off(end: .turnedOffOnMac))
        #expect(other.files.isEmpty)
    }

    @Test("the end of an older ticket, heard late, leaves the newer copy alone")
    func lateEnd() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        let newer = phone.mac.turnOn(point: try phone.key.publicKey())
        try phone.mac.publish([Self.november], seq: 1)
        let offer = try phone.mac.offer(newer)
        let store = phone.pocket.store
        // The newer copy is taken into use while the answer to the older ticket is on its way.
        phone.mac.before { _ in try? await store.adopt(offer, ticket: newer.ticket, at: PocketPhone.start) }
        #expect(await phone.pocket.collect() == .turnedOff)
        #expect(phone.pocket.record.copy?.offer.generation == newer.generation)
        #expect(phone.hasTicket)
        phone.mac.before { _ in }
        #expect(await phone.pocket.collect() == .whole(isNew: true))
        #expect(await store.index()?.seq == 1)
    }

    // MARK: - How long it opens

    @Test("it closes after the owner's days without the Mac, and when the clock goes back, until they meet")
    func age() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([Self.december])
        phone.mac.set(.offline)
        phone.clock.move(by: 30 * 86_400 - 60)
        try await phone.pocket.open()
        phone.pocket.close()
        phone.clock.move(by: 120)
        await phone.pocket.collect()
        #expect(phone.pocket.door == .tooOld)
        let unlocks = phone.key.unlocks
        await #expect(throws: PocketError.tooOld) { try await phone.pocket.open() }
        #expect(phone.key.unlocks == unlocks)
        phone.clock.set(PocketPhone.start.addingTimeInterval(-3600))
        await #expect(throws: PocketError.clockBehind) { try await phone.pocket.open() }

        phone.mac.set(.usual)
        await phone.pocket.collect()
        try await phone.pocket.open()
        #expect(phone.pocket.library?.contents.lastContact == phone.clock.now)
    }

    @Test("an index that names a file by anything but a hash, or one too large, is not taken")
    func strangeIndex() throws {
        let hash = String(repeating: "a", count: 64)
        func index(_ sha256: String, _ bytes: Int) -> PocketIndex {
            PocketIndex(
                format: 1, credentialId: "c", generation: 1, seq: 1, builtAt: "2026-12-24T12:00:00.000Z",
                manifest: PocketBlob(sha256: hash, bytes: 10), waiting: nil,
                parts: [PocketBlob(sha256: sha256, bytes: bytes)])
        }
        #expect(index(hash, 65_536).isSound)
        #expect(!index("../../record.json", 10).isSound)
        #expect(!index(hash.uppercased(), 10).isSound)
        #expect(!index(hash, 100 << 20).isSound)
        #expect(!index(hash, 0).isSound)
    }
}
