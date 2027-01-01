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

/// Body of `POST /api/gate/intents/tap`: one or more approved with one tap and no signature. Each names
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

    /// The gate says which may be approved together. Oldest first. Clearing an inbox is read and
    /// approved on its own, with who its mail is from.
    static func eligible(_ items: [WaitingItem]) -> [WaitingItem] {
        WaitingQueue.ordered(items).filter { $0.batchEligible == true && $0.kind != "email.sort" }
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

    static func refusal(_ reason: String?, name: String?) -> String {
        [
            reason == "duplicate" ? "One of them was in the list twice." : "eido refused the approval.",
            name.map { "It was \u{201C}\($0)\u{201D}." }, "Nothing was approved.",
        ].compactMap { $0 }.joined(separator: " ")
    }

    /// "Order rope changed, so nothing was approved yet."
    static func stopped(_ name: String, _ why: BatchStop.Why) -> String {
        let what = switch why {
        case .changed: "changed"
        case .reopened: "was opened somewhere else"
        case .gone: "is no longer waiting"
        case .alone: "has to be approved on its own"
        }
        return "\(name) \(what), so nothing was approved yet."
    }

    static let unconfirmed =
        "No answer came back, so these may or may not be approved. Check the list and What eido did before you try again. Nothing runs twice."
}

/// The one proposal that stopped the others of a batch, while those can still go without it.
struct BatchStop: Error, Equatable, Sendable {
    enum Why: Sendable {
        case changed, reopened, gone, alone

        /// Nil when the gate's reason is about no one proposal.
        init?(reason: String?) {
            switch reason {
            case "changed": self = .changed
            case "stale": self = .reopened
            case "not_pending", "not_found": self = .gone
            case "ineligible": self = .alone
            default: return nil
            }
        }
    }

    /// The id it was read under.
    let id: String
    let why: Why
    /// The id to read it by as it is now. Nil when it can't go with the others any more.
    var look: String?

    /// What became of it, from the list as it is now, or nil when that does not say. An edit makes a
    /// new proposal in place of the old one, so one that is gone may only have changed. The gate does
    /// not always name it: then it is the first that no longer waits.
    static func find(among ids: [String], named: String?, why: Why, in waiting: [WaitingItem]?) -> BatchStop? {
        guard let waiting else {
            return named.map { BatchStop(id: $0, why: why, look: why == .changed || why == .reopened ? $0 : nil) }
        }
        let missing = ids.first { id in !waiting.contains { $0.id == id } }
        guard let id = named ?? missing else { return nil }
        let edited = waiting.first { $0.editedFrom == id }
        guard let now = edited ?? waiting.first(where: { $0.id == id }) else { return BatchStop(id: id, why: .gone) }
        guard why != .alone, now.batchEligible == true else { return BatchStop(id: id, why: .alone) }
        return BatchStop(id: id, why: edited == nil && why == .reopened ? .reopened : .changed, look: now.id)
    }
}

/// Several proposals approved with one Face ID, or one tap when each needs only that: choose, read
/// each in full, approve, see each result. Either all are approved or none is. One that changed
/// meanwhile is named, and the others can go without it.
@MainActor
@Observable
final class ApprovalBatchModel {
    /// One proposal as it was read: what was signed and what was shown come from the same payload.
    struct Read: Equatable, Identifiable {
        let approval: CheckedApproval
        let content: ApprovalContent
        var id: String { approval.intentId }
        /// What the gate says beside the payload.
        var facts: ApprovalFacts { ApprovalFacts(approval.prepared) }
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
    /// What stopped the last try, while the others can still go.
    private(set) var stop: BatchStop?
    /// The one that is shown again as it is now.
    private(set) var renewed: String?
    /// What was left out and still waits.
    private(set) var left: [Read] = []
    /// A try was made, so Face ID asked for again needs a fresh nonce for each.
    private var isRepeat = false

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

    /// What approving now covers: everything that was read, without the one that stopped it.
    var going: [Read] {
        switch phase {
        case .reading(let reads), .signing(let reads): reads.filter { $0.id != stop?.id }
        default: []
        }
    }

    var canApprove: Bool {
        guard case .reading = phase else { return false }
        return !going.isEmpty && pause.isOver
    }

    /// One signature covers them all unless a tap is enough for each.
    var needsFace: Bool { Self.needsFace(going) }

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
        stop = nil
        renewed = nil
        left = []
        isRepeat = false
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
                let read = Read(approval: approval, content: content)
                guard read.facts.held == nil else {
                    return again("\(name(item)) can only be approved on its own. Nothing was approved.")
                }
                reads.append(read)
            } catch {
                let problem = ApprovalModel.problem(error)
                if problem == .refused, await refused() { return }
                if [.alreadyDecided, .notFound, .lapsed].contains(problem) { changed() }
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

    /// One Face ID over all of them, or none when a tap is enough for each. Each try is sent once.
    func approve() async {
        guard canApprove, case .reading(let all) = phase else { return }
        let seen = going
        if let stop, stop.why != .gone { left += all.filter { $0.id == stop.id } }
        let isAgain = isRepeat
        isRepeat = true
        notice = nil
        stop = nil
        renewed = nil
        phase = .signing(seen)
        do {
            let reads = isAgain && Self.needsFace(seen) ? try await prepared(again: seen) : seen
            let results = try await send(reads)
            chosen = []
            phase = .done(reads, results)
            changed()
        } catch {
            await settle(error, seen)
        }
    }

    private func send(_ reads: [Read]) async throws -> [BatchResult] {
        let approvals = reads.map(\.approval)
        guard Self.needsFace(reads) else {
            return try await approver.gate.tap(BatchTapBody(
                items: approvals.map { BatchTapBody.Item(intentId: $0.intentId, payloadHash: $0.payloadHash) }))
        }
        if reads.count == 1, let only = reads.first { return [try await sendAlone(only)] }
        let assertion = try await approver.signer.sign(
            challenge: CheckedApproval.batchChallenge(approvals), reason: BatchRules.faceReason(reads.map(\.content)))
        return try await approver.gate.decide(BatchDecisionBody(
            items: approvals.map { BatchDecisionBody.Item(intentId: $0.intentId, nonce: $0.prepared.nonce) },
            assertion: assertion))
    }

    /// The only one left is approved like any other on its own, and refused in a batch's words.
    private func sendAlone(_ read: Read) async throws -> BatchResult {
        do {
            let result = try await approver.approve(read.approval, reason: read.content.faceReason)
            return BatchResult(intentId: read.id, execution: result.execution?.rawValue)
        } catch let problem as ApprovalProblem {
            switch problem {
            case .unconfirmed: throw BatchProblem.unconfirmed
            case .changed: throw BatchProblem.refused(reason: "changed", intentId: read.id)
            case .alreadyDecided, .notFound, .closed, .lapsed:
                throw BatchProblem.refused(reason: "not_pending", intentId: read.id)
            default: throw BatchProblem.refused(reason: nil, intentId: read.id)
            }
        }
    }

    /// The same ones prepared once more. Each has to be word for word what was read, and so has what the
    /// gate says beside it.
    private func prepared(again seen: [Read]) async throws -> [Read] {
        var fresh: [Read] = []
        for read in seen {
            do {
                let approval = try await approver.prepare(read.id)
                guard approval.payloadHash == read.approval.payloadHash,
                      approval.prepared.isTold(as: read.approval.prepared)
                else { throw ApprovalProblem.changed }
                fresh.append(Read(approval: approval, content: read.content))
            } catch {
                switch ApprovalModel.problem(error) {
                case .changed, .unreadable: throw BatchStop(id: read.id, why: .changed)
                case .alreadyDecided, .notFound, .lapsed: throw BatchStop(id: read.id, why: .gone)
                case let problem: throw problem
                }
            }
        }
        return fresh
    }

    /// What a try that did not go through leaves the owner with.
    private func settle(_ error: any Error, _ seen: [Read]) async {
        switch error {
        case let stop as BatchStop: await halt(seen, named: stop.id, why: stop.why)
        case BatchProblem.refused(let reason, let intentId):
            if await refused() { return }
            if let why = BatchStop.Why(reason: reason) {
                await halt(seen, named: intentId, why: why)
            } else {
                finish(BatchRules.refusal(reason, name: seen.first { $0.id == intentId }?.content.title))
            }
        case BatchProblem.unconfirmed: finish(BatchRules.unconfirmed)
        default:
            // Nothing was sent.
            let problem = ApprovalProblem(error)
            if problem == .refused, await refused() { return }
            notice = problem.message
            phase = .reading(seen)
        }
    }

    /// One of them stopped the rest. The list, read again, says what became of it.
    private func halt(_ seen: [Read], named: String?, why: BatchStop.Why) async {
        let waiting = try? await approver.gate.waitingApprovals()
        guard let found = BatchStop.find(among: seen.map(\.id), named: named, why: why, in: waiting) else {
            return finish(BatchRules.refusal(nil, name: nil))
        }
        if let now = found.look { chosen.insert(now) }
        stop = found
        pause.start()
        phase = .reading(seen)
        changed()
    }

    private func finish(_ why: String) {
        phase = .stopped(why)
        chosen = []
        changed()
    }

    /// Reads the one that stopped the others again and shows it as it is now, in its place.
    func look() async {
        guard let stop, let now = stop.look, case .reading(let reads) = phase else { return }
        notice = nil
        phase = .signing(reads)
        do {
            let approval = try await approver.prepare(now)
            if approval.prepared.injection == nil, let content = ApprovalContent(approval, clock: clock()),
               content.message?.original == nil, ApprovalFacts(approval.prepared).held == nil {
                self.stop = nil
                renewed = now
                pause.start()
                phase = .reading(reads.map { $0.id == stop.id ? Read(approval: approval, content: content) : $0 })
                return
            }
            self.stop = BatchStop(id: stop.id, why: .alone)
        } catch {
            let problem = ApprovalModel.problem(error)
            if problem == .refused, await refused() { return }
            if problem == .alreadyDecided || problem == .notFound {
                self.stop = BatchStop(id: stop.id, why: .gone)
                changed()
            } else {
                notice = ApprovalModel.readingMessage(problem)
            }
        }
        phase = .reading(reads)
    }

    /// Chooses again after a batch that stopped.
    func restart() {
        guard case .stopped = phase else { return }
        notice = nil
        left = []
        isRepeat = false
        phase = .choosing
    }
}
