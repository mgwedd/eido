import Foundation

/// Who a row of the record is credited to, as the gate says it.
enum ActivityActor: Equatable, Sendable { case you, auto, gate }

/// Whether the gate can undo what a row did.
enum ActivityUndo: Equatable, Sendable { case available, done, none }

/// One row of the gate's record (`GateAuditPage`). It holds ids and hashes, never what was in a mail.
struct ActivityEntry: Decodable, Equatable, Identifiable, Sendable {
    let seq: Int
    let ts: String
    let displayActor: String
    let action: String
    let target: String
    let detailHash: String
    let undo: String
    /// The gate's own sentence for a change it made or a decision about one.
    let description: String?
    let title: String?
    let thingsTodoId: String?
    /// The run this row belongs to, by its id. Nil for a change on its own.
    var run: String? = nil

    var id: Int { seq }

    /// A value from a newer gate reads as the gate's own.
    var actor: ActivityActor {
        // A model outside eido is asked only about a question the owner typed, whoever wrote the row.
        if action == "inference.remote" { return .you }
        return switch displayActor {
        case "you": .you
        case "auto": .auto
        default: .gate
        }
    }

    var undoState: ActivityUndo {
        switch undo {
        case "available": .available
        case "done": .done
        default: .none
        }
    }

    /// The proposal this row is about. Nil for a row about anything else, such as a sign-in.
    var intentId: String? {
        let families = ["execute", "undo", "intent.", "approval.", "alert."]
        let others = ["intent.invalid", "intent.request_refused"]
        guard families.contains(where: { action.hasPrefix($0) }), !others.contains(where: { action.hasPrefix($0) }),
              !target.contains(":")
        else { return nil }
        return target
    }
}

struct ActivityPage: Decodable, Equatable, Sendable {
    let entries: [ActivityEntry]
    /// Absent on the last page.
    let nextBefore: Int?
    /// Every run that a row here belongs to, whole. Absent when there is none.
    var runs: [ActivityRun]? = nil
}

/// How a change that did not complete ended.
enum ActivityOutcome: Equatable, Sendable { case refused, failed, unknown }

/// One change that did not complete (`GateNotRunList`).
struct ActivityNotRun: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let kind: String
    /// Who asked for it: `eido`, or a party of the access rules.
    let party: String
    let connector: String?
    let title: String?
    let thingsTodoId: String?
    let outcome: String
    let code: String
    let at: String

    /// An ending this version does not know is one it can't vouch for.
    var ending: ActivityOutcome {
        switch outcome {
        case "refused": .refused
        case "failed": .failed
        default: .unknown
        }
    }

    /// It was changed after the owner approved it, so the gate stopped it before anything ran.
    var isAltered: Bool { code == "hash_mismatch" && ending != .unknown }
}

/// One step a proposal took (`GateIntentHistory`), oldest first in the list.
struct ActivityStep: Decodable, Equatable, Sendable {
    let at: String
    let to: String
    let actor: String
    let reason: String?
}

/// A change the gate stopped because it was no longer what was approved (`GateAlteredApproval`).
struct ActivityAltered: Decodable, Equatable, Sendable {
    struct Payload: Decodable, Equatable, Sendable {
        let payload: String
        /// Only its start is here.
        let cut: Bool
    }

    struct Next: Decodable, Equatable, Sendable {
        let id: String
        let state: String
    }

    let id: String
    let kind: String
    /// Absent for a change that ran without asking.
    let approvedAt: String?
    let stoppedAt: String
    /// The copy kept with the approval, sent only when the gate matched it to that approval.
    let approved: Payload?
    /// What was stopped. Anything may have written it, so it need not be JSON.
    let became: Payload
    /// `available`, `resent`, or why what was approved can't be put up again.
    let resend: String
    /// The proposal made from the approved copy, once there is one.
    let next: Next?

    /// What was approved can be put up for a new approval, or already waits for one.
    var canResend: Bool {
        guard approved != nil else { return false }
        return resend == "available" || resend == "resent" && next?.state == "pending"
    }
}

/// How a change ended when it was run again (`GateRetryResult`).
struct ActivityRetryResult: Decodable, Equatable, Sendable {
    let id: String
    let execution: String
}

/// The result of checking the whole record, row by row.
struct ActivityChain: Decodable, Equatable, Sendable {
    let ok: Bool
    let rows: Int?
    let brokenAtSeq: Int?
}

/// What Things calls a to-do that a row names only by its id.
struct ActivityTodo: Decodable, Equatable, Sendable {
    let id: String
    let title: String
    let status: String
}

extension GateClient {
    /// One page of the record, newest first. Without `everything`, reads that worked are left out.
    func activityPage(everything: Bool, before: Int? = nil) async throws -> ActivityPage {
        let path = "/api/gate/audit?limit=50" + (before.map { "&before=\($0)" } ?? "")
        guard !everything else { return try await api.get(path) }
        do {
            return try await api.get(path + "&view=actions")
        } catch APIError.http(let status, _) where status == 400 {
            // A gate from before the views can answer only with every row.
            return try await api.get(path)
        }
    }

    func activityNotRun() async throws -> [ActivityNotRun] {
        struct List: Decodable { let items: [ActivityNotRun] }
        let list: List = try await api.get("/api/gate/executions/not-run")
        return list.items
    }

    /// The steps of one proposal. Empty when the gate knows none by that id.
    func activityHistory(_ intentId: String) async throws -> [ActivityStep] {
        struct History: Decodable { let entries: [ActivityStep] }
        do {
            let history: History = try await api.get(Self.approvalPath(intentId, "history"))
            return history.entries
        } catch APIError.http(let status, _) where status == 404 {
            return []
        }
    }

    /// What was approved of an altered change and what it became. Nil once it was settled.
    func activityAltered(_ intentId: String) async throws -> ActivityAltered? {
        do {
            let altered: ActivityAltered = try await api.get(Self.activityPath(intentId, "altered"))
            guard altered.id == intentId else { throw APIError.invalidResponse }
            return altered
        } catch APIError.http(let status, _) where status == 404 || status == 409 {
            return nil
        }
    }

    func activityChain() async throws -> ActivityChain {
        try await api.get("/api/gate/audit/chain", timeout: 60)
    }

    /// The proposal made from the approved copy, prepared. It is always signed, whatever its kind,
    /// and asking again answers with the same one.
    func activityResend(_ intentId: String) async throws -> PreparedApproval {
        try await api.post(Self.activityPath(intentId, "altered/resend"), body: NoFields())
    }

    /// Lets an altered change go, with a proposal made from it that still waits.
    func activityDiscardAltered(_ intentId: String) async throws {
        struct Result: Decodable {
            let id: String
            let discarded: Bool
        }
        let result: Result = try await api.post(Self.activityPath(intentId, "altered/discard"), body: NoFields())
        guard result.id == intentId, result.discarded else { throw APIError.invalidResponse }
    }

    /// The gate runs the change before it answers, so this waits as long as an approval does.
    func activityRetry(_ intentId: String) async throws -> ActivityRetryResult {
        let result: ActivityRetryResult = try await api.post(
            Self.activityPath(intentId, "retry"), body: NoFields(), timeout: 90)
        guard result.id == intentId else { throw APIError.invalidResponse }
        return result
    }

    /// Records whether a change happened. It sends nothing and runs nothing again.
    func activityResolve(_ intentId: String, happened: Bool) async throws {
        struct Body: Encodable { let happened: Bool }
        struct Result: Decodable { let id: String }
        let result: Result = try await api.post(
            Self.activityPath(intentId, "resolve"), body: Body(happened: happened))
        guard result.id == intentId else { throw APIError.invalidResponse }
    }

    /// Proposes moving a saved email draft to the trash, and returns the id of that proposal.
    func activityDiscardDraft(_ intentId: String) async throws -> String {
        struct Result: Decodable { let id: String }
        let result: Result = try await api.post(Self.activityPath(intentId, "discard-draft"), body: NoFields())
        return result.id
    }

    private static func activityPath(_ intentId: String, _ action: String) -> String {
        "/api/gate/executions/\(CoreClient.encode(intentId))/\(action)"
    }
}

extension CoreClient {
    /// The current names of to-dos in Things. An id core has nothing for is left out.
    func activityTodos(_ ids: [String]) async throws -> [ActivityTodo] {
        struct List: Decodable { let todos: [ActivityTodo] }
        guard !ids.isEmpty else { return [] }
        let list: List = try await api.get(
            "/api/core/things/todos?ids=" + ids.prefix(100).map(Self.encode).joined(separator: ","))
        return list.todos
    }
}
