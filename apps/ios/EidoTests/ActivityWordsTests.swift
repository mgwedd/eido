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
        ("push.refused_egress", "Couldn't send a notification about approvals waiting"),
        ("future.thing_happened", "Future thing happened"),
    ])
    func labels(action: String, words: String) {
        #expect(ActivityWords.label(action) == words)
    }

    private func item(
        _ outcome: String, _ code: String, kind: String = "email.send", connector: String? = "gmail",
        at: String = "2026-05-01T10:00:00.000Z"
    ) -> ActivityNotRun {
        ActivityNotRun(
            id: "a", kind: kind, connector: connector, title: nil, thingsTodoId: nil, outcome: outcome, code: code, at: at)
    }

    @Test("how a change ended decides the one thing that can be done", arguments: [
        ("refused", "session_unavailable", ActivityIssue.Remedy.tryAgain), ("refused", "a_new_code", .tryAgain),
        ("refused", "asks_now", .nothing), ("failed", "closed", .nothing),
        ("failed", "event_changed", .nothing), ("failed", "hash_mismatch", .settleAltered),
        ("unknown", "outcome_unknown", .sayWhether), ("unknown", "changed_during_execution", .nothing),
        ("a_new_outcome", "x", .sayWhether),
    ])
    func remedies(outcome: String, code: String, remedy: ActivityIssue.Remedy) {
        #expect(ActivityIssue(item(outcome, code)).remedy == remedy)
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
        #expect(ActivityIssue(item("failed", "item_changed", connector: "things")).text
            == "The item changed in Things after you approved this, so eido left it alone. Ask for the change again.")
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
