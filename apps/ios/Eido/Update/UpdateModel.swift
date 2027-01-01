import Foundation
import Observation

/// Updates of eido on the Mac: what is new, approving it with Face ID, and following it through the
/// restart. The session holds one, so an update is followed on when its card is closed and opened.
@MainActor
@Observable
final class UpdateModel {
    enum Work: Equatable { case looking, approving }

    struct Note: Equatable {
        let text: String
        let isProblem: Bool
    }

    /// Why the last read gave nothing, where the card says more about it than `LoadProblem` does.
    @MainActor @Observable
    final class Miss { fileprivate(set) var error: APIError? }

    let loader: Loader<EidoUpdate>
    private(set) var watch = UpdateWatch.none
    private(set) var work: Work?
    private(set) var note: Note?
    /// The Mac's own words about why it can't install, or why an update went wrong.
    private(set) var problems: [SetupProblem] = []
    /// Since when no answer comes, while an update is followed.
    private(set) var awaySince: Date?
    /// Bumped to make the card read again at once.
    private(set) var round = 0

    /// Installing stays off for a moment after an offer comes on screen or turns into another one.
    private let pause: ApprovalPause
    private var shownOffer: EidoUpdate.Offer?
    private let miss: Miss
    private let acts: GateActs
    private let changed: @MainActor () -> Void
    private let now: () -> Date
    /// How often the words for an ending were asked for. The Mac's checks can be a few seconds behind.
    private var wordTries = 0
    private var endedAt: String?

    init(
        api: APIClient, signer: OwnerSigner, refused: @escaping @MainActor () async -> Bool,
        changed: @escaping @MainActor () -> Void, now: @escaping () -> Date = { Date() },
        pause: Duration = ApprovalPause.usual
    ) {
        let miss = Miss()
        self.miss = miss
        self.changed = changed
        self.now = now
        self.pause = ApprovalPause(pause)
        acts = GateActs(api: api, signer: signer, refused: refused)
        loader = Loader(onRefused: refused, fetch: {
            do {
                let update: EidoUpdate = try await api.get("/api/gate/update", timeout: 20)
                miss.error = nil
                return update
            } catch {
                miss.error = error as? APIError
                throw error
            }
        })
    }

    /// The gate answers, and the part that keeps eido running does not.
    var isKeeperAway: Bool { miss.error == .http(status: 503, code: "supervisor_unavailable") }
    var canInstall: Bool { work == nil && pause.isOver && loader.value?.offer == shownOffer }
    /// A new version of eido may answer in a form this app is too old for.
    var isUnreadable: Bool { miss.error == .invalidResponse }

    // MARK: Reading

    func read() async {
        await loader.refresh()
        followOffer()
        guard !Task.isCancelled else { return }
        guard loader.problem == nil, let update = loader.value else {
            if awaySince == nil { awaySince = now() }
            return
        }
        awaySince = nil
        watch = watch.taking(update, now: now())
        followOffer()
        // Words about the update before this one.
        if watch.isFollowing { problems = [] }
        await findWords(for: update)
        await settle(update)
    }

    /// Notes the offer whose button is on screen now. The card calls it too, since `loader` can be read
    /// again without `read`.
    func followOffer() {
        let update = watch.isFollowing ? nil : loader.value
        let offer = update?.blocked == nil ? update?.offer : nil
        if offer != nil, offer != shownOffer { pause.start() }
        shownOffer = offer
    }

    func wait(after tries: Int) -> Duration? {
        if loader.problem == .refused { return nil }
        if watch.isFollowing { return Pace.following(tries) }
        if loader.problem != nil { return Pace.gentle(tries) }
        if loader.value?.looking == true { return .seconds(2) }
        if let update = loader.value, isMissingWords(for: update) { return .seconds(3) }
        return nil
    }

    /// The problem behind an ending, or nil for one that needs no words of the Mac's checks.
    func problem(of last: EidoUpdate.Last) -> SetupProblem? { UpdateWords.problem("updates.last", last.result, in: problems) }
    func problem(blocking code: String) -> SetupProblem? { UpdateWords.problem("updates.install", code, in: problems) }

    /// How the last update ended, while that is worth showing: until this visit is over, and one that
    /// is stuck for as long as it is.
    var ending: EidoUpdate.Last? {
        if case .ended(let last) = watch { return last }
        return loader.value?.last.flatMap { $0.result == "stuck" ? $0 : nil }
    }

    private func isMissingWords(for update: EidoUpdate) -> Bool {
        guard wordTries < 4 else { return false }
        if let blocked = update.blocked, problem(blocking: blocked) == nil { return true }
        if let ending, ending.result != "installed", problem(of: ending) == nil { return true }
        return false
    }

    private func findWords(for update: EidoUpdate) async {
        guard isMissingWords(for: update) else { return }
        wordTries += 1
        if let page = try? await SetupPage.read(acts.api) { problems = page.problems }
    }

    /// Tells the Mac once that the owner sees how an update ended. After that its checks no longer
    /// speak of it, so the words come first.
    private func settle(_ update: EidoUpdate) async {
        guard case .ended(let last) = watch, last.at != endedAt, !isMissingWords(for: update) else { return }
        endedAt = last.at
        if !last.seen { _ = await acts.updateSeen() }
        changed()
    }

    // MARK: Doing

    /// Asks the Mac to look for a newer version now. The answer comes with the next read.
    func look() async {
        guard work == nil else { return }
        work = .looking
        note = nil
        // How the last one ended was read by now.
        if !watch.isFollowing { watch = .none }
        let (answer, isLooking) = await acts.lookForUpdate()
        work = nil
        note = answer.problem.map { Note(text: $0, isProblem: true) }
        if answer == .taken, !isLooking {
            note = Note(text: "eido looked less than a minute ago. Try again in a minute.", isProblem: false)
        }
        readNow()
    }

    /// Asks for the version eido went back from to be offered once more.
    func offerAgain() async {
        guard work == nil else { return }
        work = .looking
        note = nil
        if !watch.isFollowing { watch = .none }
        let answer = await acts.offerUpdateAgain()
        work = nil
        note = answer.problem.map { Note(text: $0, isProblem: true) }
        readNow()
    }

    /// Something else changed that may matter here: a repair, or an offer that ran out.
    func readNow() {
        wordTries = 0
        round += 1
    }

    /// The Mac makes a new offer when one runs out. Waits for that while `offer` is on screen.
    func renew(_ offer: EidoUpdate.Offer) async {
        let left = ISODate.parse(offer.expiresAt)?.timeIntervalSince(now()) ?? 0
        guard left > 0 else { return }
        try? await Task.sleep(for: .seconds(left))
        guard !Task.isCancelled, work == nil, loader.value?.offer?.id == offer.id else { return }
        readNow()
    }

    /// Approves exactly `offer`, the one on screen, with Face ID. Only the Mac's answers say what came
    /// of it: this follows them.
    func approve(_ offer: EidoUpdate.Offer) async {
        struct Wanted: Encodable, Sendable { let commit: String }
        struct Approval: Encodable, Sendable {
            let payload: String
            let authorization: ControlSignature
        }
        struct Taken: Decodable, Sendable {}
        guard canInstall else { return }
        work = .approving
        note = nil
        defer { work = nil }
        guard !offer.isOver(at: now()) else {
            note = Note(text: "This offer ran out. Look at the one shown now.", isProblem: false)
            readNow()
            return
        }
        let lastAt = loader.value?.last?.at
        let control = ControlApproval(api: acts.api, signer: acts.signer)
        do {
            let checked = try await control.prepare(
                "/api/gate/update/prepare", body: Wanted(commit: offer.commit), expected: offer.expected)
            let _: Taken = try await control.submit(
                checked, to: "/api/gate/update/complete", reason: "Install eido \(UpdateWords.short(offer.commit))",
                // The gate waits up to 45 seconds for the update to start before it answers.
                timeout: 60,
                body: { Approval(payload: checked.payloadText, authorization: $0) })
            follow(isSure: true, lastAt: lastAt)
        } catch {
            let problem = ControlProblem(error)
            if problem == .unconfirmed {
                follow(isSure: false, lastAt: lastAt)
                return
            }
            note = Note(text: UpdateWords.failure(problem), isProblem: problem != .cancelled)
            if problem == .sessionEnded { _ = await acts.refused() }
            if problem == .different || problem == .refused("not_found") || problem == .refused("stale") { readNow() }
        }
    }

    private func follow(isSure: Bool, lastAt: String?) {
        watch = .asked(at: now(), isSure: isSure, lastAt: lastAt)
        readNow()
    }

    // MARK: In words

    enum Standing: Equatable, Sendable {
        case ready, looking, upToDate, wentBack
        case problem(String)
    }

    /// How eido stands. Nil when the Mac has not looked, or can't install what it may have found.
    nonisolated static func standing(_ update: EidoUpdate) -> Standing? {
        if update.offer != nil { return .ready }
        if update.looking { return .looking }
        if let problem = update.lookProblem { return .problem(UpdateWords.lookProblem(problem)) }
        if update.wentBackFrom != nil { return .wentBack }
        // Blocked, the Mac makes no offer even when it found a newer version.
        return update.lookedAt == nil || update.blocked != nil ? nil : .upToDate
    }

    var title: String? {
        if watch.isFollowing { return "eido is updating" }
        guard loader.problem == nil, ending == nil, let update = loader.value, let standing = Self.standing(update)
        else { return nil }
        switch standing {
        case .ready: return "A newer eido is ready"
        case .upToDate: return "eido is up to date"
        case .wentBack: return "The newest eido did not work on your Mac"
        case .looking, .problem: return nil
        }
    }
}
