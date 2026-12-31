import Foundation
import Testing

@testable import Eido

struct ActivityWordsTests {
    @Test("an action reads in the web app's words", arguments: [
        ("execute.refused.session_unavailable", "Not done: the Mac was signed out or its helper was not running"),
        ("execute.failed.some_new_code", "Did not work"),
        ("assistant.tool_call.withheld.sensitive", "Kept something private from Claude"),
        ("things.read.items", "Read a to-do in Things"),
        ("mail.read.state.failed.busy", "Couldn't check Proton Mail for new mail: too many reads at once"),
        ("things.read.items.not_found", "Looked for a to-do in Things, not found"),
        ("push.sent.201", "Sent a notification about approvals waiting"),
        ("push.apns_connector_failed.410", "Couldn't send a notification about a connector that stopped"),
        ("altered.resend_proposed", "Put back what you approved, for you to approve again"),
        ("altered.resend_refused.no_copy", "Did not put back what you approved"),
        ("assistant.looked.mail", "Claude looked at some of your data"),
        ("access.narrowed", "You took some access away"),
        ("clean.saved", "You kept the way back for a text you cleaned"),
        ("execute.failed.already_again", "Did not work: it was asked for again meanwhile"),
        ("execute.failed.old_text_not_kept", "Did not work: what stood there could not be kept for Undo"),
        ("undo.refused.item_unreadable", "Not undone: eido could not read the item in Things"),
        ("access.open_refused", "Refused to open access without your passkey"),
        ("push.apns_changes_sent.200", "Sent a notification about many changes in a few minutes"),
        ("push.refused_egress", "Couldn't send a notification about approvals waiting"),
        ("mail.read.entries", "Read who the messages in a Proton Mail folder are from"),
        ("messages.read.people.failed.busy", "Couldn't read who your open conversations are with: too many reads at once"),
        ("routine.refused.limit", "A step of a routine did not run: it had run too often that day"),
        ("push.apns_routine_not_run_sent.200", "Sent a notification about a routine that did not run"),
        ("undo.refused.nothing_to_undo", "Not undone: there was nothing left to undo"),
        ("future.thing_happened", "Future thing happened"),
    ])
    func labels(action: String, words: String) {
        #expect(ActivityWords.label(action) == words)
    }

    private func item(
        _ outcome: String, _ code: String, kind: String = "email.send", party: String = "eido", connector: String? = "gmail",
        at: String = "2026-05-01T10:00:00.000Z"
    ) -> ActivityNotRun {
        ActivityNotRun(
            id: "a", kind: kind, party: party, connector: connector, title: nil, thingsTodoId: nil, outcome: outcome,
            code: code, at: at)
    }

    @Test("how a change ended decides the one thing that can be done", arguments: [
        ("refused", "session_unavailable", ActivityIssue.Remedy.tryAgain), ("refused", "a_new_code", .tryAgain),
        ("refused", "asks_now", .nothing), ("failed", "closed", .nothing), ("failed", "already_again", .nothing),
        ("failed", "event_changed", .nothing), ("failed", "hash_mismatch", .settleAltered),
        ("unknown", "outcome_unknown", .sayWhether), ("unknown", "changed_during_execution", .nothing),
        ("a_new_outcome", "x", .sayWhether),
    ])
    func remedies(outcome: String, code: String, remedy: ActivityIssue.Remedy) {
        let issue = ActivityIssue(item(outcome, code))
        #expect(issue.remedy == remedy)
        // Orange is for what waits for the owner, red for what has stopped.
        #expect(issue.state == (remedy == .sayWhether ? .waiting : .stopped))
    }

    @Test("a refusal says whether eido may not or could not", arguments: [
        ("refused", "asks_now", "Not allowed to run"), ("refused", "root_not_allowed", "Not allowed to run"),
        ("refused", "connector_unavailable", "Did not run"), ("failed", "not_started", "Did not run"),
        ("failed", "not_as_written", "Did not go through"),
    ])
    func refusals(outcome: String, code: String, label: String) {
        #expect(ActivityIssue(item(outcome, code)).label == label)
    }

    @Test("an email that would not have read as approved asks for plainer words")
    func notAsWritten() {
        #expect(ActivityIssue(item("failed", "not_as_written")).text
            == "The email would not have read the way you approved it, so nothing was sent. Ask for it again in plainer words.")
    }

    @Test("a change that may have been sent never says that nothing was sent")
    func unknownText() {
        for code in ["outcome_unknown", "outcome_unresolved", "changed_during_execution"] {
            let text = ActivityIssue(item("unknown", code)).text
            #expect(!text.contains("Nothing was"))
            #expect(text.contains("Sent in Gmail"))
        }
    }

    @Test("a stopped connection says which one to put right")
    func connections() {
        #expect(ActivityIssue(item("refused", "connector_unavailable")).connection == "gmail")
        #expect(ActivityIssue(item("refused", "root_not_allowed", kind: "file.move", connector: nil)).connection == "files")
        #expect(ActivityIssue(item("refused", "session_unavailable")).connection == nil)
        #expect(ActivityIssue(item("failed", "old_text_not_kept", kind: "things.update_todo", connector: "things")).text
            == "eido could not save what the to-do says now, so an undo would have lost it. Nothing changed. Change it yourself in Things.")
        #expect(ActivityIssue(item("failed", "item_changed", connector: "things")).text
            == "The item changed in Things after you approved this, so eido left it alone. Ask for the change again.")
    }

    @Test("a change that a rule stopped leads to that rule, and no other does", arguments: [
        ("closed", "email.send", "area:email"),
        ("asks_now", "email.archive", "area:email"),
        ("closed", "things.add_todo", "area:todos"),
        ("closed", "calendar.create", "area:calendar"),
        ("closed", "apple.event_update", "area:calendar"),
        ("closed", "messages.send", "area:texts"),
        ("closed", "file.move", "area:docs"),
        ("closed", "kite.fly", nil), ("hash_mismatch", "email.send", nil), ("event_changed", "calendar.edit", nil),
    ] as [(String, String, String?)])
    func rules(code: String, kind: String, thing: String?) {
        for party in ["eido", "claude"] {
            let found = ActivityIssue.rule(item("failed", code, kind: kind, party: party))
            #expect(found == thing.map { ThingRef(.access, ["thing": $0, "party": party]) })
        }
    }

    @Test("the steps say what the rules did, and what was asked for again", arguments: [
        ("approved", "policy", nil, "Allowed by your rules"), ("rejected", "policy", "closed", "Not allowed by your rules"),
        ("rejected", "gate", "closed", "Your rules no longer let this be done, so eido let it go"),
        ("rejected", "gate", "already_again", "Asked for again meanwhile, so eido let this one go"),
        ("failed", "executor", "already_again", "Asked for again meanwhile, so eido let this one go"),
        ("proposed", "approver", "renewed", "You asked for it again"),
        ("rejected", "gate", "lapsed_waited", "It waited too long, so eido let it go"),
        ("failed", "gate", "lapsed_approval_old", "It could not run within a day of your approval, so eido let it go"),
    ] as [(String, String, String?, String)])
    func steps(to: String, actor: String, reason: String?, words: String) {
        let step = ActivityStep(at: "2026-05-01T10:00:00.000Z", to: to, actor: actor, reason: reason)
        #expect(ActivityHistoryWords.words(step) == words)
    }

    @Test("a failed change asks for the owner for a week, and one only they can answer until they do")
    func window() throws {
        let now = try #require(ISODate.parse("2026-05-10T10:00:00.000Z"))
        let recent = item("failed", "event_changed", at: "2026-05-03T10:00:01.000Z")
        let old = item("failed", "event_changed", at: "2026-05-03T10:00:00.000Z")
        let unanswered = item("unknown", "outcome_unknown", at: "2026-01-01T10:00:00.000Z")
        let closed = item("unknown", "changed_during_execution", at: "2026-01-01T10:00:00.000Z")
        #expect(ActivityIssue.needingOwner([recent, old, unanswered, closed], now: now) == [recent, unanswered])
    }

    @Test("the check of the record says how much was checked, or where it breaks")
    func chain() {
        #expect(ActivityRecordWords.sound(ActivityChain(ok: true, rows: 1, brokenAtSeq: nil))
            == "Checked, complete and unaltered: 1 entry")
        #expect(ActivityRecordWords.broken(ActivityChain(ok: false, rows: nil, brokenAtSeq: 12))
            == "The record is broken at entry 12. Entries after this point can't be trusted.")
        #expect(ActivityRecordWords.broken(ActivityChain(ok: false, rows: nil, brokenAtSeq: 0))
            == "The record did not pass its check.")
    }
}
