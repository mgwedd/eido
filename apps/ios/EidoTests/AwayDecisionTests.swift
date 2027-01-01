import CryptoKit
import Foundation
import Testing

@testable import Eido

/// Deciding, writing and searching in the copy.
@MainActor
struct AwayDecisionTests {
    private func phone(_ proposal: PocketMac.Proposal) async throws -> PocketPhone {
        let phone = try PocketPhone()
        try await phone.turnOn([PocketSyncTests.december], waiting: [proposal])
        try await phone.pocket.open()
        return phone
    }

    // MARK: - What waited

    @Test("a yes is signed here and does nothing, and what was answered here is not asked again")
    func approve() async throws {
        let phone = try await phone(PocketMac.Proposal(id: "i-1"))
        let item = try await phone.waiting("i-1")
        // Nothing can be approved in the moment it comes on screen.
        let early = AwayDecision(item, pocket: phone.pocket, pause: .seconds(60))
        #expect(!early.canApprove)
        #expect(early.canTurnDown)
        let decision = AwayDecision(item, pocket: phone.pocket, pause: .zero)
        #expect(decision.isWhole)
        #expect(decision.limit == nil)
        #expect(decision.canApprove)
        let signed = phone.signer.signCount
        await decision.approve()
        #expect(decision.step == .approved)
        #expect(phone.signer.signCount == signed + 1)
        #expect(phone.mac.executed.isEmpty)
        #expect(phone.mac.paths("/api/gate/approvals/").isEmpty)
        let again = AwayDecision(item, pocket: phone.pocket, pause: .zero)
        #expect(again.step == .answered)
        #expect(!again.canApprove)
        #expect(!again.canTurnDown)
    }

    @Test("turning down asks for no Face ID, and a yes that was turned away leaves it as it was")
    func turnDown() async throws {
        let phone = try await phone(PocketMac.Proposal(id: "i-1"))
        let decision = AwayDecision(try await phone.waiting("i-1"), pocket: phone.pocket, pause: .zero)
        phone.signer.failNextSign(with: .cancelled)
        await decision.approve()
        #expect(decision.step == .ready)
        #expect(decision.problem == "Nothing was approved.")
        #expect(phone.pocket.outbox.count == 0)
        let signed = phone.signer.signCount
        let unlocks = phone.draftKey.unlocks
        await decision.turnDown(.wrongRecipient)
        #expect(decision.step == .turnedDown)
        #expect(decision.problem == nil)
        #expect(phone.signer.signCount == signed)
        #expect(phone.draftKey.unlocks == unlocks)
        #expect(phone.pocket.outbox.count == 1)
    }

    @Test("what is not whole here can only be turned down, and says why")
    func limits() async throws {
        let raw = try await phone(PocketMac.Proposal(id: "i-1", payload: "not json"))
        let unread = AwayDecision(try await raw.waiting("i-1"), pocket: raw.pocket, pause: .zero)
        #expect(!unread.isWhole)
        #expect(!unread.canApprove)
        #expect(unread.canTurnDown)
        #expect(unread.limit?.contains("can't show all of this") == true)

        let value = try await phone(PocketMac.Proposal(
            id: "i-2", kind: "confirm.field", payload: #"{"args":{"field":"total","value":"$95"},"kind":"confirm.field"}"#))
        let confirm = AwayDecision(try await value.waiting("i-2"), pocket: value.pocket, pause: .zero)
        #expect(!confirm.canApprove)
        #expect(confirm.limit?.contains("on your Mac") == true)

        // It reads whole, and still only the Mac can show whose mail it takes.
        let args = #"{"count":2,"groups":[{"change":{"read":true,"to":"archive"},"count":2,"name":"News"}],"listSha256":"x"}"#
        let sweep = try await phone(PocketMac.Proposal(
            id: "i-3", kind: "email.sort", payload: #"{"args":\#(args),"kind":"email.sort"}"#))
        let clear = AwayDecision(try await sweep.waiting("i-3"), pocket: sweep.pocket, pause: .zero)
        #expect(clear.content != nil)
        #expect(!clear.canApprove)
        #expect(clear.canTurnDown)
        #expect(clear.limit?.contains("whose mail") == true)
        let item = try await sweep.waiting("i-3")
        await #expect(throws: PocketOutbox.Problem.unreadable) {
            try await sweep.pocket.approve(item)
        }
        #expect(sweep.pocket.outbox.count == 0)
    }

    @Test("a forward waits for the email it passes on, and without that it can't be approved")
    func forward() async throws {
        let hash = String(repeating: "ab", count: 32)
        let forward = PocketMac.Proposal(
            id: "i-2", kind: "email.forward",
            payload: #"{"args":{"messageId":"m-7","messageSha256":"\#(hash)","to":["ada@example.com"]},"kind":"email.forward"}"#)
        let phone = try await phone(forward)
        let without = AwayDecision(try await phone.waiting("i-2"), pocket: phone.pocket, pause: .zero)
        #expect(without.waitsForOriginal)
        #expect(!without.canApprove)
        await without.readOriginal(in: try #require(phone.pocket.library))
        #expect(without.lacksOriginal)
        #expect(!without.canApprove)
        #expect(without.limit?.contains("not in the copy") == true)

        let original = PocketTestItem(ref: hash, at: "2026-12-04T10:00:00.000Z", title: "Quote", who: "Ortiz", body: "The visit costs $95.")
        try phone.mac.publish([("email/2026-12", [PocketSyncTests.tap, original])], seq: 21, waiting: [forward])
        await phone.pocket.collect()
        let with = AwayDecision(try await phone.waiting("i-2"), pocket: phone.pocket, pause: .zero)
        await with.readOriginal(in: try #require(phone.pocket.library))
        #expect(with.original?.value?.text == "The visit costs $95.")
        #expect(with.canApprove)
        await with.approve()
        #expect(with.step == .approved)
    }

    // MARK: - Writing

    @Test("what is missing is said once something is there, and only what is whole can be kept")
    func missing() {
        let email = AwayWriting(.email)
        #expect(email.missing == nil)
        #expect(!email.isComplete)
        email.title = "Hello"
        #expect(email.missing == "It needs an address.")
        email.to = "ada, kai@example.org"
        email.text = "Hi"
        #expect(email.missing == "One of the addresses is not whole.")
        email.to = "ada@example.com; kai@example.org"
        #expect(email.missing == nil)
        #expect(email.isComplete)
        #expect(AwayWriting.addresses(" ada@example.com;\nkai@example.org , ") == ["ada@example.com", "kai@example.org"])

        let event = AwayWriting(.event)
        event.title = "Dentist"
        #expect(event.isComplete)
        let length = event.end.timeIntervalSince(event.start)
        // The end goes along with the start.
        event.start = event.start.addingTimeInterval(86_400)
        #expect(event.end.timeIntervalSince(event.start) == length)
        event.end = event.start.addingTimeInterval(-60)
        #expect(event.missing == "It ends before it starts.")
    }

    @Test("an answer knows the conversation it is in, and can be changed until it leaves")
    func reply() async throws {
        let phone = try PocketPhone()
        var first = PocketSyncTests.tap, second = PocketSyncTests.tap
        first.thread = "tap"
        second.thread = "tap"
        second.ref = "m-9"
        second.at = "2026-12-05T09:00:00.000Z"
        try await phone.turnOn([("email/2026-12", [first, second])])
        try await phone.pocket.open()
        let row = try #require(try await phone.pocket.library?.item(.email, source: nil, ref: "m-1")?.row)
        // The copy closed while this was written, and opens again with its own Face ID.
        phone.pocket.close()
        let unlocks = phone.key.unlocks
        let writing = AwayWriting(.reply(AwayThing(row), about: row.title))
        #expect(!writing.isComplete)
        writing.text = "Thursday is fine"
        #expect(await writing.keep(in: phone.pocket))
        #expect(phone.key.unlocks == unlocks + 1)

        try await phone.pocket.outbox.open()
        let entry = try #require(phone.pocket.outbox.entries.first)
        #expect(entry.title == "Reply: Kitchen tap")
        let change = try #require(AwayWriting(changing: entry))
        #expect(change.text == "Thursday is fine")
        change.text = "Friday is better"
        #expect(await change.keep(in: phone.pocket))
        guard case .draft(.reply(let kept))? = phone.pocket.outbox.entries.first?.content else {
            Issue.record("it is no answer any more")
            return
        }
        #expect(kept.body == "Friday is better")
        #expect(kept.ref == "m-1")
        #expect(kept.newest == "m-9")
        #expect(phone.pocket.outbox.count == 1)
    }

    @Test("a line break in a title does not go along, and a changed event keeps its times")
    func fields() async throws {
        let phone = try PocketPhone()
        let writing = AwayWriting(.event)
        writing.title = "Dentist\nwith Kai"
        writing.place = " "
        #expect(await writing.keep(in: phone.pocket))
        try await phone.pocket.outbox.open()
        let entry = try #require(phone.pocket.outbox.entries.first)
        guard case .draft(.event(let event)) = entry.content else {
            Issue.record("it is no event")
            return
        }
        #expect(event.title == "Dentist with Kai")
        #expect(event.location == nil)
        let change = try #require(AwayWriting(changing: entry))
        #expect(change.start == event.start)
        #expect(change.end == event.end)
    }

    // MARK: - Searching

    @Test("a search counts what it went through, and starts over with another word")
    func search() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([PocketSyncTests.december, PocketSyncTests.november])
        try await phone.pocket.open()
        let library = try #require(phone.pocket.library)
        let search = AwaySearch()
        await search.run("tap", areas: nil, in: library)
        #expect(search.hits.map(\.row.ref) == ["m-1"])
        #expect(search.isDone)
        #expect(search.searched == search.total)
        #expect(search.missing == 0)
        #expect(search.said == "1 thing found")
        await search.run("lease", areas: [.texts], in: library)
        #expect(search.hits.isEmpty)
        #expect(search.said == "Nothing found")
        await search.run("lease", areas: [.email], in: library)
        #expect(search.hits.map(\.row.ref) == ["m-2"])
        // One that is closed says nothing about what there is.
        phone.pocket.close()
        await library.close()
        await search.run("tap", areas: nil, in: library)
        #expect(!search.isDone)
        #expect(!search.hasFailed)
    }
}
