import Foundation

/// How a decision ended, in words. Only `done` means the thing happened, or still does (`isRunning`).
struct ApprovalOutcome: Equatable, Sendable {
    let state: FlowState
    let text: String
    /// "What eido did" says more, or is where it can be settled.
    var hasMore = false
    /// Approved, and not finished yet.
    var isRunning = false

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
}
