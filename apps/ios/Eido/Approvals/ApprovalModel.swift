import Foundation
import Observation

/// One approval, from reading it to deciding it.
///
/// It prepares the proposal when its screen opens and again only when the last preparation can no
/// longer be approved, because each one replaces the nonce of the one before. What is on screen is
/// always the payload that would be signed: when another one arrives, `version` goes up so the
/// screen starts from the top, and a notice says so.
@MainActor
@Observable
final class ApprovalModel {
    enum Step: Equatable {
        /// Not read yet.
        case loading
        /// On screen and waiting for the owner.
        case ready
        /// It could not be read or shown, so there is nothing to approve.
        case blocked(ApprovalProblem)
        case decided(ApprovalOutcome)
        /// It was decided or taken back somewhere else.
        case gone(ApprovalProblem)
        /// A decision was sent and no answer came back.
        case unconfirmed(String)
    }

    enum Work: Equatable { case approving, turningDown }

    struct Notice: Equatable {
        let text: String
        var isProblem = true
    }

    private(set) var intentId: String
    private(set) var step = Step.loading
    private(set) var approval: CheckedApproval?
    /// Nil when the payload can't be shown in full, and then it can't be approved.
    private(set) var content: ApprovalContent?
    /// What the gate says beside the payload.
    private(set) var facts: ApprovalFacts?
    private(set) var notice: Notice?
    private(set) var work: Work?
    private(set) var isSlow = false
    /// Goes up each time another payload comes on screen.
    private(set) var version = 0
    /// The preparation on screen was used or refused, so it has to be read again first.
    private(set) var isSpent = false
    private var hasKey = true
    /// The email that a reply answers or a forward passes on, as the Mac has it.
    private(set) var original: Loader<ApprovalReads.Original>?
    private var originalId: String?
    /// Whose mail an `email.sort` clears, read from the list it names.
    private(set) var sort: Loader<ApprovalSort>?
    private var sortHash: String?
    private let pause: ApprovalPause

    private let approver: Approver
    private let clock: @MainActor () -> ApprovalClock
    private let changed: @MainActor () -> Void
    private let refused: @MainActor () async -> Bool
    private let readOriginal: @MainActor (String) async throws -> ApprovalReads.Original
    private let readSort: @MainActor (String) async throws -> ApprovalSort
    private let readSenders: @MainActor (String, Int, Int) async throws -> ApprovalSenderPage
    private let slowAfter: Duration
    private var generation = 0

    init(
        intentId: String, approver: Approver, changed: @escaping @MainActor () -> Void,
        refused: @escaping @MainActor () async -> Bool,
        original: @escaping @MainActor (String) async throws -> ApprovalReads.Original,
        sort: @escaping @MainActor (String) async throws -> ApprovalSort,
        senders: @escaping @MainActor (String, Int, Int) async throws -> ApprovalSenderPage,
        clock: @escaping @MainActor () -> ApprovalClock = { .device }, slowAfter: Duration = .seconds(3),
        pause: Duration = ApprovalPause.usual
    ) {
        self.intentId = intentId
        self.approver = approver
        self.changed = changed
        self.refused = refused
        readOriginal = original
        readSort = sort
        readSenders = senders
        self.clock = clock
        self.slowAfter = slowAfter
        self.pause = ApprovalPause(pause)
    }

    convenience init(intentId: String, session: Session) {
        self.init(
            intentId: intentId, approver: session.approver, changed: { session.changed() },
            refused: session.refused,
            original: { id in try await ApprovalReads.original(id, core: session.core) },
            sort: { id in try await ApprovalReads.sort(id, gate: session.gate.api) },
            senders: { id, group, offset in
                try await ApprovalReads.senders(id, group: group, offset: offset, gate: session.gate.api)
            })
    }

    var isConfirm: Bool { approval?.kind == "confirm.field" }

    /// A `confirm.field` with no card of its own to answer on, so the foot offers to turn it down.
    var isUnreadableField: Bool {
        guard isConfirm, let approval else { return false }
        return ConfirmField(approval) == nil
    }

    var canEdit: Bool {
        step == .ready && content != nil && !isConfirm && work == nil && !isSpent && hasKey
    }

    var canApprove: Bool { canEdit && !waitsForOriginal && !waitsForSort && facts?.held == nil && isPressable }

    /// False while another proposal has only just come on screen, for every button under it.
    var isPressable: Bool { step != .ready || pause.isOver }

    /// What a forward passes on is not in the proposal, so it has to be on screen before it can go.
    var waitsForOriginal: Bool { content?.kind == "email.forward" && original?.value == nil }

    /// Whose mail an `email.sort` clears has to be on screen before it can be approved.
    var waitsForSort: Bool { content?.kind == "email.sort" && sort?.value == nil }

    /// Turning down needs only the id, so it works for a payload that can't be shown too.
    var canTurnDown: Bool {
        guard work == nil else { return false }
        switch step {
        case .ready: return true
        case .blocked(let problem): return problem == .unreadable || problem == .changed
        default: return false
        }
    }

    // MARK: - Reading

    /// Reads it when the screen appears. A screen that comes back keeps what it shows.
    func open() async {
        guard approval == nil, step == .loading else { return }
        await prepare()
    }

    /// Reads it again, after a problem that the owner saw.
    func reload() async {
        guard work == nil else { return }
        notice = nil
        step = approval == nil ? .loading : step
        await prepare()
    }

    /// Asks again whether it still waits, when the waiting list no longer names it.
    func recheck() async {
        guard step == .ready, work == nil else { return }
        isSpent = true
        await prepare()
    }

    private func prepare(after notice: Notice? = nil) async {
        generation += 1
        let current = generation
        isSlow = false
        let slow = Task { [weak self, slowAfter] in
            try? await Task.sleep(for: slowAfter)
            guard !Task.isCancelled, let self, current == self.generation else { return }
            self.isSlow = true
        }
        defer {
            slow.cancel()
            if current == generation { isSlow = false }
        }
        do {
            let fresh = try await approver.prepare(intentId)
            guard current == generation else { return }
            show(fresh, notice: notice)
        } catch is CancellationError {
            return
        } catch {
            guard current == generation else { return }
            await stop(at: Self.problem(error), notice: notice)
        }
    }

    private func show(_ fresh: CheckedApproval, notice: Notice?) {
        let isAnother = approval.map { $0.payloadHash != fresh.payloadHash } ?? false
        // The same proposal, but the gate says something else of it, such as the event it changes.
        let isToldAnew = approval.map { !isAnother && !$0.prepared.isTold(as: fresh.prepared) } ?? false
        let wasHeld = facts?.held != nil
        if isAnother || isToldAnew || approval == nil { version += 1 }
        approval = fresh
        facts = ApprovalFacts(fresh.prepared, clock: clock())
        content = fresh.kind == "confirm.field" ? nil : ApprovalContent(fresh, clock: clock())
        followOriginal()
        followSort()
        pause.start()
        isSpent = false
        self.notice = isAnother
            ? Notice(text: "This changed while you were reading. Read it again before you approve.")
            : isToldAnew && !wasHeld
                ? Notice(text: "What eido has on this changed. Read it again before you approve.") : notice
        step = content == nil && fresh.kind != "confirm.field" ? .blocked(.unreadable) : .ready
    }

    /// One read serves for as long as the proposal is about the same email.
    private func followOriginal() {
        let wanted = content?.message?.original?.documentId
        guard wanted != originalId else { return }
        originalId = wanted
        guard let wanted else {
            original = nil
            return
        }
        original = Loader(onRefused: refused) { [weak self, readOriginal] in
            let found = try await readOriginal(wanted)
            self?.originalArrived()
            return found
        }
    }

    /// The senders are read once for each payload. An answer about anything else is a failure.
    private func followSort() {
        let wanted = content?.kind == "email.sort" ? approval : nil
        guard wanted?.payloadHash != sortHash else { return }
        sortHash = wanted?.payloadHash
        guard let wanted else {
            sort = nil
            return
        }
        sort = Loader(onRefused: refused) { [weak self, readSort] in
            let found = try await readSort(wanted.intentId)
            guard found.describes(wanted) else { throw ApprovalProblem.changed }
            // It can be approved from here on, and not before it was seen for a moment.
            self?.pause.start()
            return found
        }
    }

    /// The next senders of a group, added under those on screen. A read that fails leaves them.
    func moreSenders(group: Int) async {
        guard let loader = sort, var found = loader.value, found.groups.indices.contains(group),
              let page = try? await readSenders(found.intentId, group, found.groups[group].senders.count),
              loader === sort, loader.value == found else { return }
        found.groups[group].senders += page.senders
        loader.set(found)
    }

    /// A forward can be approved once its email is there, and that has to be read first.
    private func originalArrived() {
        if waitsForOriginal { pause.start() }
    }

    /// A preparation that failed. What is on screen stays readable, but can't be approved.
    private func stop(at problem: ApprovalProblem, notice: Notice?) async {
        switch problem {
        case .alreadyDecided, .notFound, .closed, .lapsed:
            step = .gone(problem)
            // Why, when what the owner just pressed is what ended it.
            self.notice = notice
            changed()
        case .changed, .unreadable:
            approval = nil
            content = nil
            facts = nil
            followSort()
            step = .blocked(problem)
        default:
            if problem == .refused, await refused() { return }
            if approval == nil {
                step = .blocked(problem)
            } else {
                isSpent = true
                self.notice = notice ?? Notice(text: Self.readingMessage(problem))
            }
        }
    }

    /// Preparing and turning down answer 409 only for a proposal that no longer waits.
    static func problem(_ error: any Error) -> ApprovalProblem {
        switch error {
        case APIError.http(404, _): .notFound
        case APIError.http(409, "lapsed"): .lapsed
        case APIError.http(409, _): .alreadyDecided
        default: ApprovalProblem(error)
        }
    }

    /// Why it could not be read, when nothing was going to be approved yet.
    static func readingMessage(_ problem: ApprovalProblem) -> String {
        switch problem {
        case .offline: "Can't reach your Mac."
        case .refused: "eido turned this down."
        default: problem.message
        }
    }

    // MARK: - Deciding

    var needsFace: Bool { approval?.needsFace ?? true }

    /// Approves the payload on screen, after Face ID unless a tap is enough. It is sent once, whatever comes back.
    func approve() async {
        guard canApprove, let approval, let content else { return }
        work = .approving
        notice = nil
        do {
            let result = try await approver.approve(approval, reason: content.faceReason)
            work = nil
            step = .decided(.approved(result.execution, kind: approval.kind))
            changed()
        } catch {
            work = nil
            await stopApproving(at: ApprovalProblem(error))
        }
    }

    private func stopApproving(at problem: ApprovalProblem) async {
        switch problem {
        case .alreadyDecided, .notFound, .closed, .lapsed:
            step = .gone(problem)
            changed()
        case .unconfirmed:
            isSpent = true
            step = .unconfirmed(problem.message)
            changed()
        case .refused, .changed:
            // The nonce may be used up, and the gate may have taken the proposal back.
            isSpent = true
            if await refused() { return }
            await prepare(after: Notice(text: problem.message))
        case .keyMissing:
            hasKey = false
            notice = Notice(text: problem.message)
        case .cancelled:
            notice = Notice(text: problem.message, isProblem: false)
        default:
            notice = Notice(text: problem.message)
        }
    }

    /// Needs no Face ID. The reason is optional.
    func turnDown(_ reason: RejectReason?) async {
        guard canTurnDown else { return }
        work = .turningDown
        notice = nil
        let kind = approval?.kind ?? ""
        do {
            try await approver.reject(intentId, reason: reason)
            work = nil
            step = .decided(.turnedDown(kind: kind))
            changed()
        } catch {
            work = nil
            switch error {
            case _ where APIError.isUnclear(error):
                isSpent = true
                step = .unconfirmed("No answer came back, so this may or may not be turned down.")
                changed()
            case APIError.http(404, _), APIError.http(409, _):
                step = .gone(Self.problem(error))
                changed()
            default:
                if await refused() { return }
                notice = Notice(text: "eido could not turn this down. It still waits for you.")
            }
        }
    }

    /// The edit is saved as a new proposal, which is shown in full and approved like any other.
    func edited(_ fresh: CheckedApproval) {
        generation += 1
        intentId = fresh.intentId
        show(fresh, notice: nil)
        notice = Notice(text: "Edited. Read it again before you approve.", isProblem: false)
        changed()
    }

    /// The value was confirmed on its own screen, which already said what happened.
    func confirmed() {
        step = .decided(.confirmed)
        changed()
    }
}
