import Foundation

/// What the gate says a decision came to (`GateDecisionResult`).
struct DecisionResult: Decodable, Equatable, Sendable {
    enum State: String, Decodable, Sendable { case approved, rejected }
    enum Execution: String, Decodable, Sendable {
        case executed, refused, failed, unknown
        /// Not finished when the gate answered a tap. It goes on by itself.
        case running
    }

    let intentId: String
    let state: State
    /// Absent when the gate reported no run, as for a rejection.
    let execution: Execution?
}

/// The reasons the gate records for turning something down. All are optional.
enum RejectReason: String, CaseIterable, Encodable, Sendable {
    case wrongRecipient = "wrong_recipient"
    case wrongContent = "wrong_content"
    case wrongTone = "wrong_tone"
    case wrongTime = "wrong_time"
    case notNeeded = "not_needed"
    case other
}

/// Prepares, approves, turns down and edits proposals. Approving takes Face ID over the exact
/// payload that was shown, or a tap for what the gate says a tap is enough for.
@MainActor
struct Approver {
    let gate: GateClient
    let signer: OwnerSigner

    /// Reads a proposal with a fresh nonce and checks it on this iPhone. Every call replaces the
    /// nonce of the one before, so only the latest result can be approved.
    func prepare(_ intentId: String) async throws -> CheckedApproval {
        try CheckedApproval(try await gate.prepareApproval(intentId))
    }

    /// Face ID over `approval`, or none when a tap is enough, then the decision. `reason` is what
    /// the Face ID prompt says.
    func approve(_ approval: CheckedApproval, reason: String) async throws -> DecisionResult {
        let assertion = approval.needsFace
            ? try await signer.sign(challenge: approval.challenge, reason: reason) : nil
        do {
            let result = if let assertion {
                try await gate.decide(ApproveBody(
                    intentId: approval.intentId, nonce: approval.prepared.nonce, assertion: assertion))
            } else {
                try await tap(approval)
            }
            guard result.intentId == approval.intentId, result.state == .approved else {
                throw ApprovalProblem.unconfirmed
            }
            return result
        } catch {
            throw ApprovalProblem(error, sent: true)
        }
    }

    /// A tap names the hash of the payload that was shown, so the gate approves that one or nothing.
    private func tap(_ approval: CheckedApproval) async throws -> DecisionResult {
        let results = try await gate.tap(BatchTapBody(
            items: [BatchTapBody.Item(intentId: approval.intentId, payloadHash: approval.payloadHash)]))
        // The gate client gives one result for each item, or throws.
        let execution = results.first?.execution.map { DecisionResult.Execution(rawValue: $0) ?? .unknown }
        return DecisionResult(intentId: approval.intentId, state: .approved, execution: execution)
    }

    /// Turning something down never needs Face ID.
    func reject(_ intentId: String, reason: RejectReason?) async throws {
        let result = try await gate.decide(RejectBody(intentId: intentId, reasonCode: reason))
        guard result.intentId == intentId, result.state == .rejected else { throw APIError.invalidResponse }
    }

    /// Sends the changed intent. The gate stores it as a new proposal and returns that one prepared,
    /// so it is shown again and approved like any other.
    func edit(_ intentId: String, to intent: JSONValue) async throws -> CheckedApproval {
        try CheckedApproval(try await gate.editApproval(intentId, intent: intent))
    }
}

struct ApproveBody: Encodable, Sendable {
    let intentId: String
    let decision = "approved"
    let nonce: String
    let assertion: DeviceAssertion
}

struct RejectBody: Encodable, Sendable {
    let intentId: String
    let decision = "rejected"
    let reasonCode: RejectReason?
}

extension GateClient {
    /// `/api/gate/approvals/:id` and what follows it, with the id percent-encoded.
    static func approvalPath(_ intentId: String, _ action: String) -> String {
        "/api/gate/approvals/\(CoreClient.encode(intentId))/\(action)"
    }

    func prepareApproval(_ intentId: String) async throws -> PreparedApproval {
        let prepared: PreparedApproval = try await api.post(Self.approvalPath(intentId, "nonce"), body: NoFields())
        guard prepared.intentId == intentId else { throw APIError.invalidResponse }
        return prepared
    }

    /// The gate runs an approved write before it answers, so this waits longer than a read.
    func decide(_ body: ApproveBody) async throws -> DecisionResult {
        try await api.post(Self.approvalPath(body.intentId, "decision"), body: body, timeout: 90)
    }

    func decide(_ body: RejectBody) async throws -> DecisionResult {
        try await api.post(Self.approvalPath(body.intentId, "decision"), body: body)
    }

    func editApproval(_ intentId: String, intent: JSONValue) async throws -> PreparedApproval {
        struct Body: Encodable { let intent: JSONValue }
        return try await api.post(Self.approvalPath(intentId, "edit"), body: Body(intent: intent))
    }
}

/// `{}`: the body of a POST that says everything in its path.
struct NoFields: Encodable, Sendable {}
