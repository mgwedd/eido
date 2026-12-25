import CryptoKit
import Foundation
import Testing

@testable import Eido

/// What is written and decided away from the Mac, and what becomes of each.
@MainActor
struct PocketOutboxTests {
    private static let todo = PocketDraft.todo(PocketDraft.Todo(title: "Buy filters"))

    /// An iPhone whose copy holds one proposal, with the copy open.
    private func phone(_ proposal: PocketMac.Proposal = PocketMac.Proposal(id: "i-1")) async throws -> PocketPhone {
        let phone = try PocketPhone()
        try await phone.turnOn([PocketSyncTests.december], waiting: [proposal])
        try await phone.pocket.open()
        return phone
    }

    /// The same, with a yes to it in the open outbox.
    private func approved(_ proposal: PocketMac.Proposal = PocketMac.Proposal(id: "i-1")) async throws -> PocketPhone {
        let phone = try await phone(proposal)
        try await phone.pocket.approve(try await phone.waiting(proposal.id))
        try await phone.pocket.outbox.open()
        return phone
    }

    private func state(_ phone: PocketPhone) -> PocketEntry.State? { phone.pocket.outbox.entries.first?.state }

    // MARK: - Keeping

    @Test("writing asks for no Face ID and reading does, and nothing readable is on disk")
    func sealed() async throws {
        let phone = try PocketPhone()
        try await phone.pocket.outbox.add(Self.todo)
        #expect(phone.draftKey.unlocks == 0)
        #expect(phone.pocket.outbox.count == 1)
        let folder = phone.pocket.store.folder.appending(path: "outbox")
        let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        #expect(files.count == 1)
        #expect(try Data(contentsOf: files[0]).range(of: Data("filters".utf8)) == nil)
        try await phone.pocket.outbox.open()
        #expect(phone.draftKey.unlocks == 1)
        #expect(phone.pocket.outbox.entries.map(\.content) == [.draft(Self.todo)])
        #expect(phone.key.unlocks == 0)

        // One file under the name of another opens nothing.
        let other = folder.appending(path: "00000000-0000-4000-8000-000000000000.draft.sealed")
        try FileManager.default.copyItem(at: files[0], to: other)
        phone.pocket.outbox.close()
        try await phone.pocket.outbox.open()
        #expect(phone.pocket.outbox.entries.count == 1)
        #expect(phone.pocket.outbox.unreadable == 1)
        phone.pocket.outbox.clearUnreadable()
        #expect(phone.pocket.outbox.count == 1)
    }

    @Test("Face ID set up anew ends unsent drafts: it says so, takes no more, and starts over once cleared")
    func lost() async throws {
        let phone = try PocketPhone()
        let outbox = phone.pocket.outbox
        try await outbox.add(Self.todo)
        phone.draftKey.changeFace()
        await phone.pocket.load()
        #expect(outbox.isLost)
        await #expect(throws: DeviceKeyError.keyMissing) { try await outbox.open() }
        await #expect(throws: PocketOutbox.Problem.isLost) { try await outbox.add(Self.todo) }
        #expect(outbox.count == 1)
        outbox.clearLost()
        #expect(outbox.count == 0)
        try await outbox.add(Self.todo)
        try await outbox.open()
        #expect(outbox.entries.count == 1)
    }

    @Test("a draft can be changed and taken back until it leaves")
    func change() async throws {
        let phone = try PocketPhone()
        let outbox = phone.pocket.outbox
        let id = try await outbox.add(Self.todo)
        await #expect(throws: PocketOutbox.Problem.incomplete) { try await outbox.add(.todo(PocketDraft.Todo(title: ""))) }
        #expect(throws: PocketOutbox.Problem.closed) { try outbox.remove(id) }
        try await outbox.open()
        let other = PocketDraft.todo(PocketDraft.Todo(title: "Buy two filters"))
        try outbox.change(id, to: other)
        phone.mac.loseAnswers(2)
        #expect(await phone.pocket.sendOutbox(phone.session) == .later)
        #expect(throws: PocketOutbox.Problem.hasLeft) { try outbox.change(id, to: Self.todo) }
        #expect(throws: PocketOutbox.Problem.hasLeft) { try outbox.remove(id) }
        #expect(phone.mac.draft(id)?["title"] as? String == "Buy two filters")
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        try outbox.remove(id)
        #expect(outbox.count == 0)
    }

    // MARK: - Drafts

    @Test("a draft goes out in the shape core takes, and says what became of it")
    func draftBody() async throws {
        let phone = try await phone()
        let row = try #require(try await phone.pocket.library?.rows(of: .email, in: "2026-12").rows.first)
        let id = try await phone.pocket.reply(to: row, "Thursday works")
        try await phone.pocket.outbox.open()
        phone.mac.answerDrafts { id in
            (200, #"{"id":"\#(id)","status":"proposed","intentId":"i-9","tier":"passkey","state":"pending","newer":2,"alsoWaiting":["i-3"]}"#)
        }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        let sent = try #require(phone.mac.draft(id))
        #expect(Set(sent.keys) == ["id", "kind", "writtenAt", "area", "source", "ref", "body"])
        #expect(sent["kind"] as? String == "reply")
        #expect(sent["ref"] as? String == "m-1")
        #expect(sent["writtenAt"] as? String == "2026-12-25T12:00:00Z")
        #expect(state(phone) == .proposed(PocketEntry.Proposed(intentId: "i-9", newer: 2, alsoWaiting: ["i-3"])))
        #expect(phone.pocket.outbox.pending == 0)
    }

    @Test("a reply names the newest message of its conversation that the copy had")
    func newest() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([("email/2026-12", [
            PocketTestItem(ref: "m-1", at: "2026-12-03T10:00:00.000Z", title: "Tap", thread: "t"),
            PocketTestItem(ref: "m-2", at: "2026-12-04T10:00:00.000Z", title: "Re: Tap", thread: "t"),
        ])])
        try await phone.pocket.open()
        let row = try #require(try await phone.pocket.library?.item(.email, source: nil, ref: "m-1")).row
        let id = try await phone.pocket.reply(to: row, "Thursday works")
        try await phone.pocket.outbox.open()
        await phone.pocket.sendOutbox(phone.session)
        #expect(phone.mac.draft(id)?["newest"] as? [String: String] == ["ref": "m-2"])
    }

    @Test("events and to-dos are sent as days and times that mean the same on the Mac")
    func bodies() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Pacific/Honolulu"))
        // 2026-12-26T06:00:00Z is still the 25th in Honolulu.
        let evening = Date(timeIntervalSince1970: 1_798_264_800)
        var event = PocketDraft.Event(title: "Sail", start: evening, end: evening.addingTimeInterval(3600))
        let timed = PocketDraft.event(event).body(id: "a", writtenAt: evening, pick: nil, calendar: calendar)
        #expect(timed["start"] == "2026-12-26T06:00:00Z")
        #expect(timed["end"] == "2026-12-26T07:00:00Z")
        #expect(timed["pick"] == nil)
        event.isAllDay = true
        event.end = evening
        let whole = PocketDraft.event(event).body(id: "a", writtenAt: evening, pick: "cal-1", calendar: calendar)
        #expect(whole["start"] == "2026-12-25T00:00:00Z")
        #expect(whole["end"] == "2026-12-26T00:00:00Z")
        #expect(whole["pick"] == "cal-1")
        let todo = PocketDraft.todo(PocketDraft.Todo(title: "Pack", when: .day(evening), deadline: evening))
            .body(id: "a", writtenAt: evening, pick: nil, calendar: calendar)
        #expect(todo["when"] == "2026-12-25")
        #expect(todo["deadline"] == "2026-12-25")
        #expect(todo["notes"] == nil)
    }

    @Test("a draft the Mac has a question about waits for the answer, and goes out again with it")
    func choice() async throws {
        let phone = try PocketPhone()
        let outbox = phone.pocket.outbox
        try await outbox.open()
        let id = try await outbox.add(Self.todo)
        phone.mac.answerDrafts { id in
            (200, #"{"id":"\#(id)","status":"needs_choice","target":"things_list","options":[{"value":"list-1","label":"Errands"}]}"#)
        }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == .needsChoice(PocketEntry.Choice(
            target: "things_list", options: [PocketEntry.Choice.Option(value: "list-1", label: "Errands")])))
        #expect(outbox.pending == 1)
        #expect(throws: PocketOutbox.Problem.notFound) { try outbox.choose("list-2", for: id) }
        try outbox.choose("list-1", for: id)
        // What was sent once stays as it was.
        #expect(throws: PocketOutbox.Problem.hasLeft) { try outbox.change(id, to: Self.todo) }
        phone.mac.answerDrafts { id in (200, #"{"id":"\#(id)","status":"refused","reason":"not_found"}"#) }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(phone.mac.draft(id)?["pick"] as? String == "list-1")
        #expect(state(phone) == .refused("not_found"))
    }

    // MARK: - Decisions

    @Test("a yes given away from the Mac is signed over exactly what was shown, and runs once when they meet")
    func approve() async throws {
        let phone = try await phone()
        phone.mac.set(.offline)
        let signed = phone.signer.signCount
        try await phone.pocket.approve(try await phone.waiting("i-1"))
        #expect(phone.signer.signCount == signed + 1)
        #expect(phone.pocket.outbox.isDecided("i-1"))
        await #expect(throws: PocketOutbox.Problem.alreadyDecided) {
            try await phone.pocket.outbox.turnDown(try await phone.waiting("i-1"))
        }
        try await phone.pocket.outbox.open()
        #expect(await phone.pocket.sendOutbox(phone.session) == .later)
        #expect(state(phone) == .kept)
        phone.mac.set(.usual)
        await phone.pocket.meet(phone.session)
        #expect(phone.mac.executed == ["i-1"])
        #expect(state(phone) == .done(execution: "executed"))
        await phone.pocket.meet(phone.session)
        #expect(phone.mac.paths("/decision").count == 1)
    }

    @Test("nothing leaves before the gate was asked whether it is the one this iPhone knows")
    func meetsFirst() async throws {
        let phone = try await approved()
        await phone.pocket.sendOutbox(phone.session)
        let order = phone.mac.requests.compactMap { $0.url?.path }.filter { $0.hasSuffix("/meet") || $0.hasSuffix("/decision") }
        // And once more after it, so that the row it keeps covers the decision.
        #expect(order.suffix(3) == [
            "/api/gate/pocket/meet", "/api/gate/approvals/i-1/decision", "/api/gate/pocket/meet",
        ])
        // The newest row is kept, and named the next time, also after the app was closed.
        await phone.relaunch()
        await phone.pocket.sendOutbox(phone.session)
        try await phone.pocket.outbox.open()
        await phone.pocket.sendOutbox(phone.session)
        #expect(phone.mac.meetings == [nil, 1, 1, 2])
    }

    @Test("a lost answer is asked for again: the yes ran once, and is told as done")
    func lostAnswer() async throws {
        let phone = try await approved()
        phone.mac.loseAnswers(1)
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(phone.mac.executed == ["i-1"])
        #expect(state(phone) == .done(execution: "executed"))
    }

    @Test("with no Mac to ask it may have run, also after the app was closed, until the Mac says")
    func mayHaveRun() async throws {
        let phone = try await approved()
        phone.mac.loseAnswers(2)
        #expect(await phone.pocket.sendOutbox(phone.session) == .later)
        #expect(state(phone) == .mayHaveRun(canAsk: true))
        let id = try #require(phone.pocket.outbox.entries.first?.id)
        #expect(throws: PocketOutbox.Problem.hasLeft) { try phone.pocket.outbox.remove(id) }
        await phone.relaunch()
        #expect(phone.pocket.outbox.isDecided("i-1"))
        try await phone.pocket.outbox.open()
        #expect(state(phone) == .mayHaveRun(canAsk: true))
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == .done(execution: "executed"))
        #expect(phone.mac.executed == ["i-1"])
        #expect(!phone.pocket.outbox.isDecided("i-1"))
    }

    @Test("a gate that has started since they met decides nothing until they meet again, and then the same yes runs")
    func stale() async throws {
        let phone = try await approved()
        phone.mac.before { [mac = phone.mac] path in
            // Between the meeting and the yes, once.
            if path.hasSuffix("/decision"), mac.paths("/decision").isEmpty { mac.restart() }
        }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(phone.mac.executed == ["i-1"])
        #expect(state(phone) == .done(execution: "executed"))
        #expect(phone.mac.paths("/decision").count == 2)
        // It had its answer, so it is not named as one without.
        #expect(phone.mac.unanswered.count == 4)
        #expect(phone.mac.unanswered.allSatisfy(\.isEmpty))
    }

    @Test("a yes that was sent without an answer is named after the gate started again, and never runs a second time")
    func unanswered() async throws {
        let phone = try await approved()
        phone.mac.loseAnswers(2)
        await phone.pocket.sendOutbox(phone.session)
        // The backup is from just before the yes, and holds every row this iPhone has seen.
        phone.mac.change("i-1") { proposal in
            proposal.isPending = true
            proposal.approvedWith = nil
        }
        phone.mac.restart()
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(phone.mac.unanswered.suffix(2) == [[PocketMac.Proposal(id: "i-1").nonce], []])
        #expect(phone.mac.executed == ["i-1"])
        // It did run, which nobody can tell any more, so it is never told as not done.
        #expect(state(phone) == .mayHaveRun(canAsk: false))
    }

    @Test("closed in the middle of sending, the app opens again with a yes that may have run")
    func closedWhileSending() async throws {
        let phone = try await approved()
        let folder = phone.pocket.store.folder.appending(path: "outbox")
        let kept = folder.deletingLastPathComponent().appending(path: "outbox-then")
        phone.mac.before { path in
            // What is on disk while the yes is on its way is all that a closed app has.
            if path.hasSuffix("/decision") { try? FileManager.default.copyItem(at: folder, to: kept) }
        }
        await phone.pocket.sendOutbox(phone.session)
        let after = PocketOutbox(folder: kept, key: phone.draftKey)
        try await after.open()
        #expect(after.entries.map(\.state) == [.mayHaveRun(canAsk: true)])
    }

    @Test("what the gate says of a yes it does not take is what the entry says", arguments: [
        ("approved", nil, .approvedElsewhere), ("turned_down", nil, .turnedDownElsewhere),
        ("edited", "i-2", .replaced(by: "i-2")), ("lapsed", nil, .lapsed), ("let_go", nil, .refused("let_go")),
    ] as [(String, String?, PocketEntry.State)])
    func decidedElsewhere(how: String, replacedBy: String?, expected: PocketEntry.State) async throws {
        let phone = try await approved()
        phone.mac.change("i-1") { proposal in
            proposal.isPending = false
            proposal.how = how
            proposal.replacedBy = replacedBy
        }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == expected)
        #expect(phone.mac.executed.isEmpty)
    }

    @Test("a gate that does not say how it was decided is asked for its record", arguments: [
        ("rejected", "approver", "edited", .replaced(by: nil)), ("rejected", "approver", nil, .turnedDownElsewhere),
        ("rejected", "system", "lapsed_waited", .lapsed), ("executed", "executor", nil, .approvedElsewhere),
        ("rejected", "system", "closed", .refused("let_go")),
    ] as [(String, String, String?, PocketEntry.State)])
    func fromRecord(to: String, actor: String, reason: String?, expected: PocketEntry.State) async throws {
        let phone = try await approved()
        phone.mac.keepHowToItself()
        phone.mac.change("i-1") { proposal in
            proposal.isPending = false
            var step = ["at": "2026-12-24T13:00:00.000Z", "to": to, "actor": actor]
            step["reason"] = reason
            proposal.steps = [step]
        }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == expected)
    }

    @Test("a yes that ended is told as not run, with why", arguments: [
        ("copy_off", .copyOff), ("device_revoked", .deviceRemoved), ("restored", .restored),
    ] as [(String, PocketEntry.NotRun)])
    func ended(reason: String, expected: PocketEntry.NotRun) async throws {
        let phone = try await approved()
        phone.mac.change("i-1") { $0.ended = reason }
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == .notRun(expected))
        #expect(phone.mac.executed.isEmpty)
        // It still waits, so it can be decided again.
        #expect(!phone.pocket.outbox.isDecided("i-1"))
    }

    @Test("a refusal keeps its code, and only one that is the gate's own", arguments: [
        (409, "lapsed", .lapsed), (403, "forbidden", .refused("forbidden")),
        (403, "verification_failed", .refused("verification_failed")), (429, "rate_limited", .kept),
        (503, "busy", .mayHaveRun(canAsk: true)),
    ] as [(Int, String, PocketEntry.State)])
    func refused(status: Int, code: String, expected: PocketEntry.State) async throws {
        let phone = try await approved()
        phone.mac.change("i-1") { $0.refusal = (status, code) }
        await phone.pocket.sendOutbox(phone.session)
        #expect(state(phone) == expected)
        #expect(phone.mac.executed.isEmpty)
    }

    @Test("a change that was approved and stopped is told by its outcome")
    func stopped() async throws {
        let phone = try await approved()
        phone.mac.keepExecutionToItself()
        await phone.pocket.sendOutbox(phone.session)
        #expect(state(phone) == .done(execution: "failed"))
    }

    @Test("a session that is over leaves everything for the next one")
    func sessionOver() async throws {
        let phone = try await approved()
        phone.mac.endSession()
        #expect(await phone.pocket.sendOutbox(phone.session) == .sessionEnded)
        #expect(state(phone) == .kept)
    }

    @Test("a Mac that went back in time gets no yes from before, and one that had left may have run")
    func restored() async throws {
        let phone = try await approved()
        // One that has left, with no answer, and one that has not.
        phone.mac.loseAnswers(2)
        await phone.pocket.sendOutbox(phone.session)
        try phone.mac.publish(
            [PocketSyncTests.december], seq: 21,
            waiting: [PocketMac.Proposal(id: "i-2"), PocketMac.Proposal(id: "i-3")])
        await phone.pocket.collect()
        phone.clock.move(by: 60)
        try await phone.pocket.approve(try await phone.waiting("i-2"))
        phone.clock.move(by: 60)
        try await phone.pocket.outbox.turnDown(try await phone.waiting("i-3"), reason: .notNeeded)
        let decisions = phone.mac.paths("/decision").count
        phone.mac.goBack()
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(phone.pocket.outbox.entries.map(\.state) == [
            .done(execution: nil), .notRun(.restored), .mayHaveRun(canAsk: false),
        ])
        #expect(phone.mac.executed == ["i-1"])
        // A no carries no signature and takes nothing, so it is sent all the same.
        #expect(phone.mac.paths("/decision").count == decisions + 1)
        #expect(phone.mac.turnedDown == ["i-3"])

        // The gate as it is now is the one this iPhone knows from here on.
        await phone.pocket.sendOutbox(phone.session)
        #expect(phone.mac.meetings.last == 4)
        for id in phone.pocket.outbox.entries.map(\.id) { try phone.pocket.outbox.remove(id) }
        #expect(phone.pocket.outbox.count == 0)
    }

    @Test("a yes signed before this iPhone was set up again is not sent")
    func earlierKey() async throws {
        let phone = try await approved()
        _ = try await phone.signer.createKey()
        await phone.pocket.sendOutbox(phone.session)
        #expect(state(phone) == .notRun(.deviceRemoved))
        #expect(phone.mac.paths("/decision").isEmpty)
    }

    @Test("a no needs no Face ID, and finds itself when its answer was lost")
    func turnDown() async throws {
        let phone = try await phone()
        let signed = phone.signer.signCount
        try await phone.pocket.outbox.turnDown(try await phone.waiting("i-1"), reason: .wrongTime)
        #expect(phone.signer.signCount == signed)
        #expect(phone.draftKey.unlocks == 0)
        try await phone.pocket.outbox.open()
        phone.mac.loseAnswers(1)
        #expect(await phone.pocket.sendOutbox(phone.session) == .finished)
        #expect(state(phone) == .done(execution: nil))
        #expect(phone.mac.turnedDown == ["i-1"])
    }

    @Test("a no to something that was changed since says which version waits now")
    func noToEdited() async throws {
        let phone = try await phone()
        try await phone.pocket.outbox.turnDown(try await phone.waiting("i-1"))
        try await phone.pocket.outbox.open()
        phone.mac.change("i-1") { proposal in
            proposal.isPending = false
            proposal.how = "edited"
            proposal.replacedBy = "i-2"
        }
        await phone.pocket.sendOutbox(phone.session)
        #expect(state(phone) == .replaced(by: "i-2"))
        #expect(phone.pocket.outbox.entries.first?.decision?.isApproval == false)
    }

    @Test("what the gate could not name can't be approved away from it")
    func held() async throws {
        let phone = try await phone(PocketMac.Proposal(
            id: "i-1", kind: "calendar.delete", payload: #"{"args":{"eventUid":"e-1"},"kind":"calendar.delete"}"#))
        let waiting = try await phone.waiting("i-1")
        #expect(waiting.approval != nil)
        await #expect(throws: PocketOutbox.Problem.unreadable) { try await phone.pocket.approve(waiting) }
        try await phone.pocket.outbox.turnDown(waiting)
        #expect(phone.pocket.outbox.isDecided("i-1"))
    }

    @Test("what can't be shown in full can't be approved, and a forward needs its email first")
    func notShown() async throws {
        let phone = try await phone(PocketMac.Proposal(id: "i-1", payload: "not json"))
        let signed = phone.signer.signCount
        await #expect(throws: PocketOutbox.Problem.unreadable) {
            try await phone.pocket.approve(try await phone.waiting("i-1"))
        }
        // The email is on the Mac under the hash of its text, and so is the copy's.
        let hash = String(repeating: "ab", count: 32)
        let forward = PocketMac.Proposal(
            id: "i-2", kind: "email.forward",
            payload: #"{"args":{"messageId":"m-7","messageSha256":"\#(hash)","to":["ada@example.com"]},"kind":"email.forward"}"#)
        let original = PocketTestItem(
            ref: hash, at: "2026-12-04T10:00:00.000Z", title: "Quote", body: "The visit costs $95.")
        try phone.mac.publish([("email/2026-12", [PocketSyncTests.tap, original])], seq: 21, waiting: [forward])
        await phone.pocket.collect()
        let library = try #require(phone.pocket.library)
        let wrong = try await library.item(.email, source: nil, ref: "m-1")
        for shown in [nil, wrong] {
            await #expect(throws: PocketOutbox.Problem.needsOriginal) {
                try await phone.pocket.approve(try await phone.waiting("i-2"), original: shown)
            }
        }
        #expect(phone.signer.signCount == signed)
        try await phone.pocket.approve(
            try await phone.waiting("i-2"), original: try await library.item(.email, source: nil, ref: hash))
        #expect(phone.pocket.outbox.isDecided("i-2"))
    }
}
