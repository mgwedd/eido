import SwiftUI

/// How a decision ended, in words. Only `done` means the thing happened, or still does (`isRunning`).
struct ApprovalOutcome: Equatable, Sendable {
    let state: FlowState
    let text: String
    /// "What eido did" says more, or is where it can be settled.
    var hasMore = false
    /// Approved, and not finished yet.
    var isRunning = false

    /// It went wrong or is unclear, and "What eido did" is where to go on.
    var needsLook: Bool { hasMore && !isRunning }

    /// The screen's title once it is over.
    var title: String {
        if isRunning { return "Approved" }
        return state == .done ? "Done" : hasMore ? "Look at this" : "Turned down"
    }

    /// After an approval. Without an execution the gate only recorded the yes.
    static func approved(_ execution: DecisionResult.Execution?, kind: String) -> ApprovalOutcome {
        switch execution {
        case nil: ApprovalOutcome(state: .done, text: "Approved.")
        case .executed: ApprovalOutcome(state: .done, text: ApprovalWords.outcome(.executed, kind: kind))
        case .running:
            ApprovalOutcome(
                state: .done, text: ApprovalWords.outcome(.running, kind: kind), hasMore: true, isRunning: true)
        case .refused, .failed, .unknown:
            ApprovalOutcome(
                state: .stopped, text: ApprovalWords.outcome(execution ?? .unknown, kind: kind), hasMore: true)
        }
    }

    static func turnedDown(kind: String) -> ApprovalOutcome {
        ApprovalOutcome(
            state: .stopped,
            text: ApprovalWords.isSend(kind) ? "Turned down. Nothing was sent." : "Turned down. Nothing was changed.")
    }

    static let confirmed = ApprovalOutcome(state: .done, text: "Done.")

    /// What the hand feels. Only what is done feels like it, what still runs is quiet, and turning
    /// something down is a light touch.
    var feedback: SensoryFeedback? {
        if isRunning { return nil }
        return state == .stopped && !hasMore ? .impact(weight: .light) : state.feedback
    }

    /// The first sentence, which says what happened, and what else there is to know.
    static func sentences(_ text: String) -> (first: String, rest: String?) {
        if let end = text.range(of: ". ") {
            return (String(text[..<end.lowerBound]), String(text[end.upperBound...]))
        }
        return (text.hasSuffix(".") ? String(text.dropLast()) : text, nil)
    }
}

extension ApprovalModel.Step {
    /// Decided, here or somewhere else, or sent with no answer.
    var isOver: Bool {
        switch self {
        case .decided, .gone, .unconfirmed: true
        case .loading, .ready, .blocked: false
        }
    }

    /// What the hand feels when this step comes after `before`. One that was over before it could
    /// be read is only said.
    func feedback(after before: Self) -> SensoryFeedback? {
        switch self {
        case .decided(let outcome): outcome.feedback
        case .gone: before == .ready ? FlowState.stopped.feedback : nil
        case .unconfirmed: FlowState.stopped.feedback
        case .loading, .ready, .blocked: nil
        }
    }
}

extension ApprovalBatchModel.Phase {
    var feedback: SensoryFeedback? {
        switch self {
        case .choosing, .preparing, .reading, .signing: nil
        case .done(_, let results): Self.isRunning(results) ? nil : Self.state(results).feedback
        case .stopped: FlowState.stopped.feedback
        }
    }

    /// Of all of them together: one that did not go through is what to look at.
    static func state(_ results: [BatchResult]) -> FlowState {
        results.contains { $0.state == .stopped } ? .stopped : .done
    }

    /// Nothing went wrong, and not all of it is done yet.
    static func isRunning(_ results: [BatchResult]) -> Bool {
        state(results) == .done && results.contains(where: \.isRunning)
    }
}

extension WaitingList {
    /// How many wait besides `ids`, which were decided. Nil until the list came back without them.
    func left(after ids: [String]) -> Int? {
        guard hasLoaded, problem == nil, !items.contains(where: { ids.contains($0.id) }) else { return nil }
        return items.count
    }
}
