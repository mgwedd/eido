import SwiftUI
import Testing

@testable import Eido

struct ApprovalOutcomeTests {
    @Test("only what is done feels like success", arguments: [
        (DecisionResult.Execution.executed, SensoryFeedback.success), (.running, nil), (.refused, .error),
        (.failed, .error), (.unknown, .error),
    ] as [(DecisionResult.Execution, SensoryFeedback?)])
    func approved(execution: DecisionResult.Execution, feedback: SensoryFeedback?) {
        let outcome = ApprovalOutcome.approved(execution, kind: "email.send")
        #expect(outcome.feedback == feedback)
        #expect(outcome.needsLook == (feedback == .error))
    }

    @Test("turning something down is a light touch, not an error")
    func turnedDown() {
        let outcome = ApprovalOutcome.turnedDown(kind: "email.send")
        #expect(outcome.feedback == .impact(weight: .light))
        #expect(!outcome.needsLook)
    }

    @Test("no answer feels like an error, and one decided elsewhere only when it was being read")
    func steps() {
        let lost = ApprovalModel.Step.unconfirmed("No answer came back.")
        #expect(lost.feedback(after: .ready) == .error)
        let gone = ApprovalModel.Step.gone(.alreadyDecided)
        #expect(gone.feedback(after: .ready) == .error)
        #expect(gone.feedback(after: .loading) == nil)
        #expect(ApprovalModel.Step.ready.feedback(after: .loading) == nil)
    }

    @Test("several feel done only when each of them is", arguments: [
        (["executed", nil], SensoryFeedback.success), (["executed", "running"], nil),
        (["executed", "running", "failed"], .error), (["executed", "a new word"], .error),
    ] as [([String?], SensoryFeedback?)])
    func several(executions: [String?], feedback: SensoryFeedback?) {
        let results = executions.enumerated().map { BatchResult(intentId: "i-\($0.offset)", execution: $0.element) }
        #expect(ApprovalBatchModel.Phase.done([], results).feedback == feedback)
    }

    @Test("several that did not go through feel like an error")
    func severalStopped() {
        #expect(ApprovalBatchModel.Phase.stopped(BatchRules.unconfirmed).feedback == .error)
    }

    @Test("what happened comes first, and nothing of the rest is lost", arguments: [
        ("Sent.", "Sent", nil),
        ("Turned down. Nothing was sent.", "Turned down", "Nothing was sent."),
        ("Eido can't tell whether this went through. Check where it was going. Eido won't do it again.",
         "Eido can't tell whether this went through", "Check where it was going. Eido won't do it again."),
    ] as [(String, String, String?)])
    func sentences(text: String, first: String, rest: String?) {
        let sentences = ApprovalOutcome.sentences(text)
        #expect(sentences.first == first)
        #expect(sentences.rest == rest)
    }
}
