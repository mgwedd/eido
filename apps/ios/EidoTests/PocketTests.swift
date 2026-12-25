import CryptoKit
import Foundation
import Testing

@testable import Eido

/// Turning the copy on and off, and what Face ID has to do with it.
@MainActor
struct PocketTests {
    private let parts = [PocketSyncTests.december]

    @Test("the iPhone asks with its own signature, a passkey allows it on the Mac, and one Face ID takes it into use")
    func turnOn() async throws {
        let phone = try PocketPhone()
        #expect(phone.pocket.standing == .off(end: nil))
        try await phone.pocket.ask(phone.session)
        #expect(phone.pocket.standing == .asked)
        #expect(phone.signer.signCount == 1)
        #expect(phone.key.unlocks == 0)
        try phone.mac.allow()
        try phone.mac.publish(parts, seq: 1)
        await phone.pocket.meet(phone.session)
        #expect(phone.pocket.standing == .offered)
        try await phone.pocket.accept()
        #expect(phone.pocket.standing == .on)
        #expect(phone.pocket.builtAt == ISODate.parse("2026-12-24T12:00:00.000Z"))
        #expect(phone.pocket.bytes > 65_536 * 2)
    }

    @Test("a request whose answer is lost counts when the Mac has it")
    func lostRequest() async throws {
        let phone = try PocketPhone()
        phone.mac.loseAnswers(1)
        try await phone.pocket.ask(phone.session)
        #expect(phone.pocket.standing == .asked)
    }

    @Test("Face ID set up anew: nothing opens the copy, nothing is erased, and a new one takes its place")
    func newFace() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        let files = phone.files
        phone.key.changeFace()
        await #expect(throws: DeviceKeyError.keyMissing) { try await phone.pocket.open() }
        #expect(phone.pocket.standing == .lost)
        #expect(phone.pocket.door == .keyLost)
        #expect(phone.files == files)

        try await phone.pocket.ask(phone.session)
        #expect(phone.pocket.standing == .asked)
        #expect(phone.files == files)
        await phone.pocket.meet(phone.session)
        #expect(phone.pocket.standing == .asked)
        try phone.mac.allow()
        try phone.mac.publish(parts, seq: 1)
        await phone.pocket.meet(phone.session)
        #expect(phone.pocket.standing == .offered)
        #expect(phone.files.isEmpty)
        try await phone.pocket.accept()
        try await phone.pocket.open()
        #expect(phone.pocket.library != nil)
    }

    @Test("a Face ID that did not match or was cancelled leaves everything as it was", arguments: [
        DeviceKeyError.cancelled, .biometryFailed,
    ])
    func noMatch(error: DeviceKeyError) async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        phone.key.failNextUnlock(with: error)
        await #expect(throws: error) { try await phone.pocket.open() }
        #expect(phone.pocket.standing == .on)
        try await phone.pocket.open()
        #expect(phone.pocket.library != nil)
    }

    @Test("closing drops the open copy and the open outbox")
    func close() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        try await phone.pocket.open()
        try await phone.pocket.outbox.add(.todo(PocketDraft.Todo(title: "Buy filters")))
        try await phone.pocket.outbox.open()
        let library = try #require(phone.pocket.library)
        phone.pocket.close()
        #expect(phone.pocket.library == nil)
        #expect(!phone.pocket.outbox.isOpen)
        #expect(phone.pocket.outbox.entries.isEmpty)
        #expect(phone.pocket.outbox.pending == 1)
        // It closes on its own actor, a moment later.
        while (try? await library.rows(of: .email, in: "2026-12")) != nil { await Task.yield() }
        await #expect(throws: PocketError.closed) { try await library.waiting() }
    }

    @Test("turned off here without the Mac, it is gone at once, and the Mac hears of it when they meet")
    func turnOffAway() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        phone.mac.set(.offline)
        try await phone.pocket.turnOff(phone.session)
        #expect(phone.pocket.standing == .off(end: .turnedOffHere))
        #expect(phone.files.isEmpty)
        #expect(!phone.hasTicket)
        #expect(phone.mac.disabled.isEmpty)
        phone.mac.set(.usual)
        await phone.pocket.meet(phone.session)
        #expect(phone.mac.disabled == [independentSHA256(Data(phone.mac.credentialId.utf8))])
        #expect(phone.pocket.standing == .off(end: .turnedOffHere))
        #expect(phone.pocket.record.goodbye == nil)
    }

    @Test("asked for again after that, the old one ends first and the new one stays asked for")
    func askAfterTurnOff() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        phone.mac.set(.offline)
        try await phone.pocket.turnOff(nil)
        phone.mac.set(.usual)
        try await phone.pocket.ask(phone.session)
        #expect(phone.mac.disabled.count == 1)
        await phone.pocket.meet(phone.session)
        #expect(phone.mac.disabled.count == 1)
        #expect(phone.pocket.standing == .asked)
    }

    @Test("what was written here outlives the copy, whichever way that ends")
    func draftsStay() async throws {
        for turnsOffHere in [true, false] {
            let phone = try PocketPhone()
            try await phone.turnOn(parts)
            try await phone.pocket.outbox.add(.todo(PocketDraft.Todo(title: "Buy filters")))
            if turnsOffHere {
                try await phone.pocket.turnOff(phone.session)
            } else {
                phone.mac.turnOff()
                await phone.pocket.collect()
            }
            #expect(phone.pocket.record.copy == nil)
            #expect(phone.pocket.outbox.pending == 1)
            // Also when the copy's own key goes with it.
            phone.key.deleteKey()
            await phone.relaunch()
            try await phone.pocket.outbox.open()
            #expect(phone.pocket.outbox.entries.map(\.content) == [.draft(.todo(PocketDraft.Todo(title: "Buy filters")))])
        }
    }

    @Test("removed in eido, the ticket has the last word; taken off here, the copy goes at once")
    func removed() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn(parts)
        phone.mac.set(.offline)
        await phone.pocket.forget(because: .revoked)
        #expect(phone.pocket.standing == .on)
        phone.mac.set(.usual)
        phone.mac.turnOff()
        await phone.pocket.forget(because: .revoked)
        #expect(phone.pocket.standing == .off(end: .turnedOffOnMac))
        #expect(phone.files.isEmpty)

        let other = try PocketPhone()
        try await other.turnOn(parts)
        try await other.pocket.outbox.add(.todo(PocketDraft.Todo(title: "Buy filters")))
        await other.pocket.forget(because: nil)
        #expect(other.files.isEmpty)
        #expect(!other.hasTicket)
        #expect(other.pocket.outbox.count == 1)
    }
}
