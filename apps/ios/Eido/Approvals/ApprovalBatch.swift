import Foundation
import Observation

/// Body of `POST /api/gate/approvals/batch/decision`: one signature over every item, in this order.
struct BatchDecisionBody: Encodable, Sendable {
    struct Item: Encodable, Equatable, Sendable {
        let intentId: String
        let nonce: String
    }

    let items: [Item]
    let assertion: DeviceAssertion
}

/// Body of `POST /api/gate/intents/tap`: several approved with one tap and no signature. Each names
/// the hash of the payload that was on screen, so nothing is approved that was not shown.
struct BatchTapBody: Encodable, Sendable {
    struct Item: Encodable, Equatable, Sendable {
        let intentId: String
        let payloadHash: String
    }

    let items: [Item]
}

/// How one approved item's change stands (`GateBatchDecisionResult`).
struct BatchResult: Decodable, Equatable, Identifiable, Sendable {
    let intentId: String
    /// Absent when the gate ran nothing. A state this app does not know keeps its own word.
    let execution: String?

    var id: String { intentId }

    /// Not finished when the gate answered. It goes on by itself.
    var isRunning: Bool { execution == "running" }

    var state: FlowState {
        switch execution {
        case nil, "executed", "running": .done
        default: .stopped
        }
    }

    func text(kind: String) -> String {
        switch execution {
        case nil: "Approved."
        case "running": "Approved and still running. If it does not finish, What eido did says so."
        default: ApprovalWords.outcome(execution.flatMap { DecisionResult.Execution(rawValue: $0) } ?? .unknown, kind: kind)
        }
    }
}

/// Why a batch did not go through.
enum BatchProblem: Error, Equatable, Sendable {
    /// The gate said no: nothing in it was approved. It names the item at fault when there is one.
    case refused(reason: String?, intentId: String?)
    /// It was sent and no clear answer came back.
    case unconfirmed
}

extension GateClient {
    /// Approves every item or none. The gate answers within half a minute, with what has finished.
    func decide(_ body: BatchDecisionBody) async throws -> [BatchResult] {
        try await decide(
            try JSONEncoder().encode(body), at: "/api/gate/approvals/batch/decision", for: body.items.map(\.intentId))
    }

    /// The same for ones that each need only a tap. The gate refuses all of them when one needs more.
    func tap(_ body: BatchTapBody) async throws -> [BatchResult] {
        try await decide(try JSONEncoder().encode(body), at: "/api/gate/intents/tap", for: body.items.map(\.intentId))
    }

    private func decide(_ body: Data, at path: String, for ids: [String]) async throws -> [BatchResult] {
        struct Answer: Decodable {
            let state: String
            let items: [BatchResult]
        }
        /// The gate's error body; `reason` and `intentId` come with `batch_refused`.
        struct Refusal: Decodable {
            let code: String
            let reason: String?
            let intentId: String?
        }
        guard let url = api.origin.url(path) else { throw APIError.invalidResponse }
        var request = URLRequest(url: url, timeoutInterval: 90)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await api.transport.send(request)
        } catch {
            throw BatchProblem.unconfirmed
        }
        if (200..<300).contains(response.statusCode) {
            guard let answer = try? JSONDecoder().decode(Answer.self, from: data), answer.state == "approved",
                  answer.items.map(\.intentId) == ids else { throw BatchProblem.unconfirmed }
            return answer.items
        }
        // A server error says nothing about whether the approval was taken before it.
        guard response.statusCode < 500 else { throw BatchProblem.unconfirmed }
        let refusal = try? JSONDecoder().decode(Refusal.self, from: data)
        throw BatchProblem.refused(
            reason: refusal?.reason ?? (refusal?.code == "not_found" ? "not_found" : nil), intentId: refusal?.intentId)
    }
}

/// The rules and the words of approving several at once, as on the web.
enum BatchRules {
    static let least = 2
    static let most = 10

    /// The gate says which may be approved together. Oldest first.
    static func eligible(_ items: [WaitingItem]) -> [WaitingItem] {
        WaitingQueue.ordered(items).filter { $0.batchEligible == true }
    }

    /// What "Choose all" picks. A to-do that is already settled is left for the owner to look at.
    static func all(_ items: [WaitingItem], todos: [String: ApprovalTodo]) -> [String] {
        let open = eligible(items).filter { item in
            item.thingsTodoId.flatMap { todos[$0]?.settled } == nil
        }
        return open.prefix(most).map(\.id)
    }

    /// Why one can't be approved with others. The gate decides; this only says why.
    static func alone(_ item: WaitingItem) -> String {
        let why: String? = item.injection != nil ? "contains flagged text" : reason(item.kind)
        return why.map { "One at a time: \($0)" } ?? "One at a time"
    }

    private static func reason(_ kind: String) -> String? {
        switch kind {
        case "email.send", "email.reply", "email.forward", "messages.send": "goes to another person"
        case "calendar.create", "calendar.edit", "calendar.delete": "sends an invitation"
        case "confirm.field": "needs you to check a value"
        default:
            kind.hasPrefix("email.") ? "changes your mailbox" : kind.hasPrefix("file.") ? "changes your files" : nil
        }
    }

    static func summary(_ results: [BatchResult]) -> String {
        let stopped = results.filter { $0.state == .stopped }.count
        let running = results.filter(\.isRunning).count
        var parts = ["Approved \(results.count)."]
        if stopped > 0 { parts.append("\(stopped) did not go through.") }
        if running > 0 { parts.append("\(running) still running.") }
        return parts.joined(separator: " ")
    }

    /// What Face ID says. The gate lets nothing in a batch reach other people, and if it ever does,
    /// this says so.
    static func faceReason(_ contents: [ApprovalContent]) -> String {
        let reaching = contents.compactMap(\.reach).count
        let start = "Approve these \(contents.count)"
        return reaching == 0 ? start : "\(start). \(reaching == 1 ? "1 reaches" : "\(reaching) reach") other people"
    }

    static func refusal(_ reason: String?, name: String?, tapped: Bool = false) -> String {
        let why = switch reason {
        case "duplicate": "One of them was in the list twice."
        case "not_found": "One of them is no longer waiting."
        case "not_pending": "One of them was already decided, or your rules no longer let it be done."
        case "stale": "One of them was opened again after you read it. Read them again."
        case "changed" where tapped: "One of them changed since you read it. Read them again."
        case "changed": "One of them was no longer what eido was going to do, so eido took it back."
        case "ineligible": "One of them can only be approved on its own."
        default: "Eido refused the approval."
        }
        return [why, name.map { "It was \u{201C}\($0)\u{201D}." }, "Nothing was approved."]
            .compactMap { $0 }.joined(separator: " ")
    }

    static let unconfirmed =
        "No answer came back, so these may or may not be approved. Check the list and What eido did before you try again. Nothing runs twice."
}

/// Several proposals approved with one Face ID, or one tap when each needs only that: choose, read
/// each in full, approve, see each result. Either all are approved or none is.
@MainActor
@Observable
final class ApprovalBatchModel {
    /// One proposal as it was read: what was signed and what was shown come from the same payload.
    struct Read: Equatable, Identifiable {
        let approval: CheckedApproval
        let content: ApprovalContent
        var id: String { approval.intentId }
    }

    enum Phase: Equatable {
        case choosing
        case preparing
        case reading([Read])
        case signing([Read])
        case done([Read], [BatchResult])
        /// Nothing more to do with this selection.
        case stopped(String)
    }

    private(set) var phase = Phase.choosing
    private(set) var chosen: Set<String> = []
    private(set) var notice: String?

    private let approver: Approver
    private let changed: @MainActor () -> Void
    private let refused: @MainActor () async -> Bool
    private let clock: @MainActor () -> ApprovalClock
    private let pause: ApprovalPause

    init(
        approver: Approver, changed: @escaping @MainActor () -> Void, refused: @escaping @MainActor () async -> Bool,
        clock: @escaping @MainActor () -> ApprovalClock = { .device }, pause: Duration = ApprovalPause.usual
    ) {
        self.approver = approver
        self.changed = changed
        self.refused = refused
        self.clock = clock
        self.pause = ApprovalPause(pause)
    }

    convenience init(session: Session) {
        self.init(approver: session.approver, changed: { session.changed() }, refused: session.refused)
    }

    /// What is chosen, still waits and may still be approved with others, oldest first.
    func selection(in items: [WaitingItem]) -> [WaitingItem] {
        BatchRules.eligible(items).filter { chosen.contains($0.id) }
    }

    func canChoose(_ item: WaitingItem, in items: [WaitingItem]) -> Bool {
        item.batchEligible == true && (chosen.contains(item.id) || selection(in: items).count < BatchRules.most)
    }

    func canRead(_ items: [WaitingItem]) -> Bool {
        phase == .choosing && (BatchRules.least...BatchRules.most).contains(selection(in: items).count)
    }

    var canApprove: Bool {
        guard case .reading(let reads) = phase else { return false }
        return reads.count >= BatchRules.least && pause.isOver
    }

    /// One signature covers them all unless a tap is enough for each.
    var needsFace: Bool {
        switch phase {
        case .reading(let reads), .signing(let reads): Self.needsFace(reads)
        default: true
        }
    }

    private static func needsFace(_ reads: [Read]) -> Bool { reads.contains { $0.approval.needsFace } }

    func toggle(_ item: WaitingItem, in items: [WaitingItem]) {
        guard phase == .choosing, canChoose(item, in: items) else { return }
        notice = nil
        if chosen.remove(item.id) == nil { chosen.insert(item.id) }
    }

    func choose(_ ids: [String]) {
        guard phase == .choosing else { return }
        notice = nil
        chosen = Set(ids)
    }

    func backToChoosing() {
        guard case .reading = phase else { return }
        notice = nil
        phase = .choosing
    }

    /// Prepares each one in turn, so each has its own fresh nonce, and stops at the first that can't
    /// be read or shown.
    func read(_ items: [WaitingItem]) async {
        guard canRead(items) else { return }
        notice = nil
        phase = .preparing
        var reads: [Read] = []
        for item in selection(in: items) {
            do {
                let approval = try await approver.prepare(item.id)
                guard approval.prepared.injection == nil else {
                    return again("\(name(item)) can only be approved on its own. Nothing was approved.")
                }
                guard let content = ApprovalContent(approval, clock: clock()) else {
                    return again("\(name(item)) can't be shown in full. Nothing was approved.")
                }
                // The email behind it has to be read beside it, which only its own screen does.
                guard content.message?.original == nil else {
                    return again("\(name(item)) can only be approved on its own. Nothing was approved.")
                }
                reads.append(Read(approval: approval, content: content))
            } catch {
                let problem = ApprovalModel.problem(error)
                if problem == .refused, await refused() { return }
                if problem == .alreadyDecided || problem == .notFound { changed() }
                return again("\(name(item)): \(ApprovalModel.readingMessage(problem))")
            }
        }
        pause.start()
        phase = .reading(reads)
    }

    private func name(_ item: WaitingItem) -> String { WaitingQueue.name(item, todo: nil) }

    private func again(_ why: String) {
        notice = why
        phase = .choosing
    }

    /// One Face ID over all of them, or none when a tap is enough for each. Sent once.
    func approve() async {
        guard canApprove, case .reading(let reads) = phase else { return }
        notice = nil
        phase = .signing(reads)
        let approvals = reads.map(\.approval)
        let needsFace = Self.needsFace(reads)
        var assertion: DeviceAssertion?
        if needsFace {
            do {
                assertion = try await approver.signer.sign(
                    challenge: CheckedApproval.batchChallenge(approvals), reason: BatchRules.faceReason(reads.map(\.content)))
            } catch {
                notice = ApprovalProblem(error).message
                phase = .reading(reads)
                return
            }
        }
        do {
            let results: [BatchResult]
            if let assertion {
                results = try await approver.gate.decide(BatchDecisionBody(
                    items: approvals.map { BatchDecisionBody.Item(intentId: $0.intentId, nonce: $0.prepared.nonce) },
                    assertion: assertion))
            } else {
                results = try await approver.gate.tap(BatchTapBody(
                    items: approvals.map { BatchTapBody.Item(intentId: $0.intentId, payloadHash: $0.payloadHash) }))
            }
            phase = .done(reads, results)
        } catch BatchProblem.refused(let reason, let intentId) {
            if await refused() { return }
            let title = reads.first { $0.id == intentId }?.content.title
            phase = .stopped(BatchRules.refusal(reason, name: title, tapped: !needsFace))
        } catch {
            phase = .stopped(BatchRules.unconfirmed)
        }
        chosen = []
        changed()
    }

    /// Chooses again after a batch that stopped.
    func restart() {
        guard case .stopped = phase else { return }
        notice = nil
        phase = .choosing
    }
}
