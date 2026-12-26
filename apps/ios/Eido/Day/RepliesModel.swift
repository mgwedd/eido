import Foundation
import Observation

/// A thread or text conversation that waits for the owner's answer, as `GET /api/core/mail` lists it.
struct OwedReply: Decodable, Equatable, Identifiable, Sendable {
    struct Row: Decodable, Equatable, Sendable {
        struct Party: Decodable, Equatable, Sendable {
            let name: String?
            let address: String?
        }

        /// `mail` or `text`.
        let kind: String
        /// The newest message of the thread.
        let documentId: String
        let sender: Party
        let subject: String?
        let date: String?
    }

    /// What the thread already has in line, or had done with it.
    struct Live: Decodable, Equatable, Sendable {
        let intentId: String
        let kind: String
        let state: String
    }

    let row: Row
    let obligationId: Int
    /// Every open reply of the thread. All of them are settled together.
    let obligationIds: [Int]
    let deadline: String?
    /// `ready`, `preparing` or `failed`.
    let preparation: String
    /// How many texts eido prepared to pick from.
    let drafts: Int
    let live: Live?

    var id: Int { obligationId }
    /// Who wrote and about what, as they put it.
    var who: String { ApprovalText.line(row.sender.name ?? row.sender.address ?? "Unknown") }
    var about: String? { row.subject.map(ApprovalText.line) }
    var isText: Bool { row.kind == "text" }
}

/// What eido prepared for one reply. All of it is text a model wrote from the thread.
struct PreparedReply: Decodable, Equatable, Sendable {
    struct Option: Decodable, Equatable, Sendable {
        let outcome: String
        let body: String
    }
    struct Quote: Decodable, Equatable, Sendable { let text: String }

    let outOfDate: Bool
    /// Set when the texts can only be copied: `group` or `service`.
    let copyOnly: String?
    let summary: [String]
    let ask: Quote?
    let deadline: Quote?
    let options: [Option]
    let injectionSuspected: Bool
}

/// Core's answer to a request for a reply: where the proposal stands.
struct ReplyProposal: Decodable, Equatable, Sendable {
    let intentId: String
    let state: String
    let kind: String?
}

struct ReplyDraftBody: Encodable, Equatable, Sendable {
    let obligationId: Int
    /// The owner's own choice of text. Without it the model on the Mac writes a draft.
    var body: String?
    /// Sends the text once approved, instead of saving a draft.
    var send: Bool?
}

/// Why no reply was put in line.
enum ReplyProblem: Equatable, Sendable {
    case noAnswer, stopped, noDraft, exists, tooMany, unfinished, closed, notServed, turnedAway, refused

    init(_ error: any Error) {
        switch error {
        case _ where APIError.isUnclear(error): self = .noAnswer
        case APIError.http(let status, let code):
            switch code {
            case "connector_paused": self = .stopped
            case "no_draft": self = .noDraft
            case "draft_exists": self = .exists
            case "rate_limited": self = .tooMany
            case "invalid": self = .unfinished
            case "invalid_transition": self = .closed
            case "not_found": self = .notServed
            default: self = status == 401 || status == 403 ? .turnedAway : .refused
            }
        default: self = .refused
        }
    }

    var message: String {
        switch self {
        case .noAnswer: "No answer came back, so this may or may not be in line. Check what waits for you before you try again."
        case .stopped: "That connection has stopped, so nothing was drafted."
        case .noDraft: "eido could not write a reply here. Nothing was saved."
        case .exists: "There is already a reply in line for this one."
        case .tooMany: "Too many drafts this hour. Try again later."
        case .unfinished: "eido can't use this text. Fill in what is missing first."
        case .closed: "This reply is no longer open."
        case .notServed: "This reply may be gone, or no AI model is set up on your Mac."
        case .turnedAway: "Your Mac turned this down. Nothing was drafted."
        case .refused: "This did not work. Nothing was saved. Try again."
        }
    }
}

extension CoreClient {
    /// The open replies the owner owes, urgent first, then newest first.
    func owedReplies() async throws -> [OwedReply] {
        struct Body: Decodable { let needsReply: [OwedReply] }
        let body: Body = try await api.get("/api/core/mail", timeout: 30)
        return body.needsReply
    }

    /// Nil when nothing is prepared, or no model is set up to prepare it.
    func preparedReply(_ obligation: Int) async throws -> PreparedReply? {
        struct Body: Decodable {
            struct Reply: Decodable {
                let obligationId: Int
                let preparation: PreparedReply?
            }
            let replies: [Reply]
        }
        do {
            let body: Body = try await api.get("/api/core/replies/prepared?ids=\(obligation)")
            return body.replies.first { $0.obligationId == obligation }?.preparation
        } catch APIError.http(404, _) {
            return nil
        }
    }

    /// Puts one reply in line. A draft is written by the model on the Mac, which takes its time.
    func draftReply(_ body: ReplyDraftBody) async throws -> ReplyProposal {
        try await api.post("/api/core/replies/draft", body: body, timeout: 180)
    }
}

/// The replies the owner owes, the ones they wait for, and what was done about each on this card.
@MainActor
@Observable
final class RepliesModel {
    /// What is happening to one row, by its obligation.
    enum Work: Equatable, Sendable {
        case drafting
        case draftFailed(ReplyProblem)
        case settling
        /// Off the list. `problem` is why undoing it did not work.
        case settled(canUndo: Bool, problem: DueChangeProblem?)
        case undoing
        case settleFailed(DueChangeProblem)
    }

    /// Where a reply stands, by what the gate says of the thread's proposal.
    enum Standing: Equatable, Sendable {
        case open
        case waits(String)
        case draftSaved(String)
        case sent(String)
        case inHand(String)
    }

    let owed: Loader<[OwedReply]>
    let awaited: Loader<DueItems>
    let connections: Loader<[DayConnection]>
    private var works: [Int: Work] = [:]
    /// What eido prepared for the rows the owner opened.
    private(set) var prepared: [Int: Loader<PreparedReply?>] = [:]

    /// Rows settled here, kept until the card goes so that it can be undone.
    private var keptOwed: [Int: OwedReply] = [:]
    private var keptAwaited: [Int: DueItem] = [:]
    /// What this iPhone closed of each row, which is what Undo opens again.
    private var closed: [Int: [Int]] = [:]
    /// When core last answered a change of a row. A list read after that knows better.
    private var answeredAt: [Int: Date] = [:]
    /// What core answered to a draft, until the list is read again.
    private var proposed: [Int: (proposal: ReplyProposal, at: Date)] = [:]

    private let core: CoreClient
    private let changed: @MainActor () -> Void
    private let refused: @MainActor () async -> Bool

    init(
        core: CoreClient, gate: GateClient, changed: @escaping @MainActor () -> Void,
        refused: @escaping @MainActor () async -> Bool
    ) {
        self.core = core
        self.changed = changed
        self.refused = refused
        owed = Loader(onRefused: refused) { try await core.owedReplies() }
        awaited = Loader(onRefused: refused) { try await core.openDueItems(direction: "waiting") }
        connections = Loader(onRefused: refused) { try await gate.dayConnections() }
    }

    // MARK: Rows

    var owedRows: [OwedReply] {
        let listed = owed.value ?? []
        let known = Set(listed.map(\.id))
        let kept = keptOwed.values.filter { !known.contains($0.id) && isKept($0.id, since: owed.readAt) }
        return listed + kept.sorted { $0.id < $1.id }
    }

    /// How many still wait for the owner's answer.
    var owedCount: Int { owedRows.filter { !isSettled($0.id) }.count }

    var awaitedRows: [DueItem] {
        let listed = awaited.value?.items ?? []
        let known = Set(listed.map(\.id))
        let kept = keptAwaited.values.filter { !known.contains($0.id) && isKept($0.id, since: awaited.readAt) }
        return listed + kept.sorted { $0.id < $1.id }
    }

    /// What is happening to a row. One that is listed again after it was settled is open again.
    func work(_ row: Int) -> Work? {
        guard case .settled? = works[row], let answered = answeredAt[row] else { return works[row] }
        let isOwedAgain = (owed.value ?? []).contains { $0.id == row } && (owed.readAt ?? .distantPast) > answered
        let isAwaitedAgain = (awaited.value?.items ?? []).contains { $0.id == row }
            && (awaited.readAt ?? .distantPast) > answered
        return isOwedAgain || isAwaitedAgain ? nil : works[row]
    }

    func isSettled(_ row: Int) -> Bool {
        switch work(row) {
        case .settled?, .undoing?: true
        default: false
        }
    }

    /// A row that left the list stays while it can be undone, and after that until the list is read.
    private func isKept(_ row: Int, since readAt: Date?) -> Bool {
        isSettled(row) || (answeredAt[row].map { $0 > (readAt ?? .distantPast) } ?? false)
    }

    func standing(_ reply: OwedReply) -> Standing {
        // The answer to a draft counts until the list is read again.
        if let answer = proposed[reply.id], answer.at >= (owed.readAt ?? .distantPast) {
            return Self.standing(
                intent: answer.proposal.intentId, kind: answer.proposal.kind ?? "email.draft", state: answer.proposal.state)
        }
        guard let live = reply.live else { return .open }
        return Self.standing(intent: live.intentId, kind: live.kind, state: live.state)
    }

    private static func standing(intent: String, kind: String, state: String) -> Standing {
        switch state {
        case "proposed", "pending": .waits(intent)
        case "executed": kind == "email.draft" ? Standing.draftSaved(intent) : Standing.sent(intent)
        case "rejected", "failed": .open
        default: .inHand(intent)
        }
    }

    /// The mail that is missing from the list because its connection does not work.
    var missingMail: String? {
        let names = (connections.value ?? [])
            .filter { ["gmail", "proton-mail"].contains($0.name) && $0.credentialStored != false }
            .filter { !$0.enabled || $0.health != "healthy" }
            .map(\.title)
        guard !names.isEmpty else { return nil }
        let list = DayWords.list(names)
        return names.count == 1
            ? "\(list) is not working, so its newest mail is not here."
            : "\(list) are not working, so their newest mail is not here."
    }

    // MARK: Drafting

    /// Reads what eido prepared for a row the owner opened.
    func prepare(_ reply: OwedReply) async {
        guard reply.drafts > 0 else { return }
        let loader: Loader<PreparedReply?>
        if let known = prepared[reply.id] {
            loader = known
        } else {
            let core = self.core
            let id = reply.obligationId
            loader = Loader(onRefused: refused) { try await core.preparedReply(id) }
            prepared[reply.id] = loader
        }
        await loader.refresh()
    }

    /// A text can be used once it says something and no gap the model left is still in it.
    static func isFinished(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !text.contains("[[") && !text.contains("]]")
    }

    /// Asks for a reply: `text` to send once approved, or without one a draft by the model on the
    /// Mac. Returns the proposal to open when it waits for the owner.
    func draft(_ reply: OwedReply, text: String? = nil) async -> String? {
        guard !isBusy(reply.id) else { return nil }
        works[reply.id] = .drafting
        do {
            let proposal = try await core.draftReply(ReplyDraftBody(
                obligationId: reply.obligationId, body: text, send: text == nil ? nil : true))
            works.removeValue(forKey: reply.id)
            proposed[reply.id] = (proposal: proposal, at: Date())
            changed()
            if case .waits(let intent) = standing(reply) { return intent }
            return nil
        } catch {
            let problem = ReplyProblem(error)
            works[reply.id] = .draftFailed(problem)
            // Reading again shows whether it is in line after all. Nothing is sent twice.
            if problem == .noAnswer || problem == .exists { changed() }
            if problem == .turnedAway { _ = await refused() }
            return nil
        }
    }

    // MARK: Settling

    func settle(_ reply: OwedReply) async {
        keptOwed[reply.id] = reply
        await settle(reply.id, reply.obligationIds.isEmpty ? [reply.obligationId] : reply.obligationIds)
    }

    func settle(_ item: DueItem) async {
        keptAwaited[item.id] = item
        await settle(item.id, [item.id])
    }

    /// Settles each of `ids`. One that is already closed is as it should be.
    private func settle(_ row: Int, _ ids: [Int]) async {
        guard !isBusy(row) else { return }
        // Trying again after a failure goes on with the rest; anything else starts over.
        if case .settleFailed? = works[row] {} else { closed[row] = [] }
        works[row] = .settling
        do {
            for id in ids where closed[row]?.contains(id) != true {
                do {
                    try await core.changeDueItem(id, .resolve)
                    closed[row, default: []].append(id)
                } catch APIError.http(_, let code) where code == "invalid_transition" || code == "not_found" {
                    continue
                }
            }
            works[row] = .settled(canUndo: closed[row]?.isEmpty == false, problem: nil)
            answeredAt[row] = Date()
            changed()
        } catch {
            let problem = DueChangeProblem(error)
            works[row] = .settleFailed(problem)
            // Reading again shows what became of it. Nothing is sent twice.
            if problem == .noAnswer { changed() }
            if problem == .turnedAway { _ = await refused() }
        }
    }

    /// Opens again what `settle` closed.
    func undo(_ row: Int) async {
        guard case .settled? = work(row), let ids = closed[row], !ids.isEmpty else { return }
        works[row] = .undoing
        do {
            for id in ids {
                try await core.changeDueItem(id, .reopen)
                closed[row]?.removeAll { $0 == id }
            }
            works.removeValue(forKey: row)
            answeredAt[row] = Date()
            changed()
        } catch {
            let problem = DueChangeProblem(error)
            works[row] = .settled(canUndo: true, problem: problem)
            if problem == .noAnswer { changed() }
            if problem == .turnedAway { _ = await refused() }
        }
    }

    private func isBusy(_ row: Int) -> Bool {
        switch works[row] {
        case .settling?, .undoing?, .drafting?: true
        default: false
        }
    }
}

enum ReplyWords {
    /// What a reply the owner waits for is about: the mail's title, else what follows the name in
    /// the line core wrote.
    static func subject(_ item: DueItem) -> String { ApprovalText.line(rawSubject(item)) }

    private static func rawSubject(_ item: DueItem) -> String {
        if let title = item.source.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
        if item.action.hasPrefix("Waiting on "), let colon = item.action.range(of: ": ") {
            let rest = item.action[colon.upperBound...].trimmingCharacters(in: .whitespaces)
            if !rest.isEmpty { return rest }
        }
        return item.action
    }

    /// "waiting 4 days", from the day of the newest message to today.
    static func waiting(since text: String?, now: Date, zone: TimeZone = .current) -> String? {
        days(since: text, now: now, zone: zone).map { waited($0, today: "came today") }
    }

    /// The same for an answer the owner waits for, counted from the message it is to.
    static func awaited(since text: String?, now: Date, zone: TimeZone = .current) -> String? {
        days(since: text, now: now, zone: zone).map { waited($0, today: "waiting since today") }
    }

    private static func waited(_ days: Int, today: String) -> String {
        days <= 0 ? today : days == 1 ? "waiting 1 day" : "waiting \(days) days"
    }

    private static func days(since text: String?, now: Date, zone: TimeZone) -> Int? {
        guard let text, let date = ISODate.parse(text), let sent = DueDay(date, in: zone),
              let today = DueDay(now, in: zone)
        else { return nil }
        return sent.days(to: today)
    }

    /// "answer 2 days late" or "answer due Dec 29, in 5 days".
    static func deadline(_ text: String?, today: DueDay, locale: Locale = .current) -> String? {
        guard let day = text.flatMap({ DueDay($0) }) else { return nil }
        return "answer \(DayWords.due(day, today: today, locale: locale))"
    }

    /// When an answer to the owner was to be expected.
    static func expected(_ day: DueDay?, today: DueDay, locale: Locale = .current) -> String? {
        guard let day else { return nil }
        switch day.days(to: today) {
        case ..<0: return "expected by \(day.text(today: today, locale: locale))"
        case 0: return "expected by today"
        case 1: return "expected yesterday"
        case let days: return "expected \(days) days ago"
        }
    }
}
