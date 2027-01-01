import Foundation
import Observation

/// A yes or a no the owner gave on this iPhone, away from the Mac.
struct PocketDecision: Codable, Equatable, Sendable {
    /// The signature over one approval, as the gate takes it.
    struct Signed: Codable, Equatable, Sendable {
        let nonce: String
        let credentialId: String
        let authenticatorData: String
        let clientDataJSON: String
        let signature: String
    }

    let intentId: String
    let kind: String
    /// One line that tells it from another: "Email to ada@example.com".
    let title: String?
    /// Nil for a no.
    let signed: Signed?
    /// Why it was turned down, when the owner said.
    let reason: String?

    var isApproval: Bool { signed != nil }
}

/// One thing in the outbox, and what became of it.
struct PocketEntry: Codable, Identifiable, Equatable, Sendable {
    enum Content: Codable, Equatable, Sendable {
        case draft(PocketDraft)
        case decision(PocketDecision)
    }

    struct Choice: Codable, Equatable, Sendable {
        struct Option: Codable, Equatable, Sendable {
            let value: String
            let label: String
        }

        /// `mail_connector`, `apple_calendar`, `apple_reminder_list` or `things_list`.
        let target: String
        let options: [Option]
    }

    /// What core made of a draft.
    struct Proposed: Codable, Equatable, Sendable {
        let intentId: String
        /// How many messages came in that conversation after the ones the copy had.
        let newer: Int
        /// Other proposals in the same conversation that wait for a yes.
        let alsoWaiting: [String]
    }

    enum NotRun: String, Codable, Equatable, Sendable {
        /// The copy it was signed in was turned off or replaced.
        case copyOff
        /// This iPhone was removed from eido, or set up anew.
        case deviceRemoved
        /// The Mac went back to an older copy of its data.
        case restored
    }

    enum State: Codable, Equatable, Sendable {
        /// On this iPhone only. It can be taken back.
        case kept
        /// The Mac has to know one thing first and has proposed nothing. `choose` sends it on.
        case needsChoice(Choice)
        /// On its way. From here on it can't be changed or taken back.
        case sending
        /// It was sent and no answer came, so the Mac may have done it. With `canAsk` the next meeting finds
        /// out; without, nobody can say any more.
        case mayHaveRun(canAsk: Bool)
        /// A draft arrived. It is a proposal now and waits for a yes, or has gone on from there.
        case proposed(Proposed)
        /// The Mac took this decision. For a yes, `execution` says how the change ended
        /// (`DecisionResult.Execution`); nil while that is not known, and for a no.
        case done(execution: String?)
        /// It had been turned down before this arrived.
        case turnedDownElsewhere
        /// It had been approved before this arrived, with another yes than this one.
        case approvedElsewhere
        /// It had been changed before this arrived. The newer version has its own yes or no to give.
        case replaced(by: String?)
        /// It waited too long, or its event had begun, so nothing was done.
        case lapsed
        /// The Mac turned it down, by its code. Nothing was done.
        case refused(String)
        /// This yes counts no more and nothing was done. The proposal still waits on the Mac.
        case notRun(NotRun)

        /// It leaves with the next meeting, or that asks what became of it.
        var goesOut: Bool {
            switch self {
            case .kept, .sending, .mayHaveRun(canAsk: true): true
            default: false
            }
        }

        var isOver: Bool {
            if case .needsChoice = self { false } else { !goesOut }
        }
    }

    /// Made here, and the same each time it is sent.
    let id: String
    let writtenAt: Date
    var content: Content
    var state = State.kept
    /// It has left at least once, so what it says stays as it is.
    var hasLeft = false
    var pick: String?

    var decision: PocketDecision? { if case .decision(let decision) = content { decision } else { nil } }
}

/// What was written and decided on this iPhone while the Mac was away.
///
/// Each entry is a file of its own, sealed to a key that this iPhone made for itself and that has nothing
/// to do with the copy. So writing asks for no Face ID and reading does, and turning the copy off loses
/// none of it. An entry ends in a state that says what became of it, and stays until the owner clears it.
@MainActor
@Observable
final class PocketOutbox {
    enum Problem: Error, Equatable {
        /// The draft lacks something or is too long.
        case incomplete
        /// The proposal can't be shown in full, or nobody can say what it is about, so it can't be approved here.
        case unreadable
        /// A forward passes on an email that has to be on screen first.
        case needsOriginal
        /// A yes or a no to this proposal is in the outbox already.
        case alreadyDecided
        /// It has left, so it can't be changed or taken back any more.
        case hasLeft
        case notFound
        /// What is in the outbox can't be opened any more. It has to be cleared before anything is added.
        case isLost
        /// The outbox is not open.
        case closed
    }

    /// How a round of sending ended.
    enum Sending: Equatable, Sendable {
        case finished
        /// The Mac did not answer, or could not take it now. The rest waits.
        case later
        case sessionEnded
    }

    /// The newest first. Empty while it is closed: `count` and `pending` are known then too.
    private(set) var entries: [PocketEntry] = []
    private(set) var isOpen = false
    /// Face ID was asked for, and the outbox is being read.
    private(set) var isOpening = false
    private(set) var isSending = false
    private(set) var count = 0
    /// How many are not over: they wait for the Mac, or for a choice.
    private(set) var pending = 0
    /// Face ID was set up anew, which ended the key they were sealed to. Only `clearLost` helps.
    private(set) var isLost = false
    /// Entries whose files are damaged. They can only be cleared.
    var unreadable: Int { isOpen ? damaged.count : 0 }
    private var damaged: [String] = []

    @ObservationIgnored private let folder: URL
    @ObservationIgnored private let key: any PocketKey
    @ObservationIgnored private let now: @Sendable () -> Date
    /// Goes up when it closes, so that an opening that was under way stays closed.
    @ObservationIgnored private var turn = 0

    init(folder: URL, key: any PocketKey, now: @escaping @Sendable () -> Date = { Date() }) {
        self.folder = folder
        self.key = key
        self.now = now
        look()
    }

    // MARK: - Opening

    /// Face ID, unless there is nothing in it. Throws `DeviceKeyError`. A second call while the first one
    /// waits for Face ID does nothing.
    func open() async throws {
        guard !isOpen, !isOpening else { return }
        isOpening = true
        defer { isOpening = false }
        look()
        guard count > 0 else {
            show([], damaged: [])
            return
        }
        guard !isLost else { throw DeviceKeyError.keyMissing }
        let started = turn
        let opener: any PocketOpener
        do {
            opener = try await key.unlock(reason: "Open what you wrote on this iPhone")
        } catch DeviceKeyError.keyMissing {
            isLost = true
            throw DeviceKeyError.keyMissing
        }
        defer { opener.close() }
        var files: [String]
        var read: [(name: String, entry: PocketEntry?)]
        repeat {
            files = names
            read = await Self.read(files, in: folder, with: opener)
            // Something may have been written meanwhile, which needs no Face ID.
        } while files != names
        guard started == turn else { throw PocketError.closed }
        if read.allSatisfy({ $0.entry == nil }) {
            // Not one opens, so it is the key.
            isLost = true
            throw DeviceKeyError.keyMissing
        }
        show(Self.latest(read.compactMap { $0.entry }), damaged: read.filter { $0.entry == nil }.map { $0.name })
    }

    /// Off the main actor: the Secure Enclave takes its time for each.
    private nonisolated static func read(
        _ names: [String], in folder: URL, with opener: any PocketOpener
    ) async -> [(name: String, entry: PocketEntry?)] {
        names.map { ($0, read(folder.appending(path: $0), with: opener)) }
    }

    private func show(_ entries: [PocketEntry], damaged: [String]) {
        self.entries = entries.map { entry in
            // The app was closed while it was on its way, so no answer to it was heard.
            var entry = entry
            if entry.state == .sending, !isSending { entry.state = .mayHaveRun(canAsk: true) }
            return entry
        }.sorted { ($0.writtenAt, $0.id) > ($1.writtenAt, $1.id) }
        self.damaged = damaged
        isOpen = true
    }

    /// The app can be closed between writing an entry's new file and removing the old one. What became of
    /// it is only in the new one.
    private static func latest(_ entries: [PocketEntry]) -> [PocketEntry] {
        Array(Dictionary(entries.map { ($0.id, $0) }) { $0.state.isOver ? $0 : $1 }.values)
    }

    /// Drops everything that was read. The files stay.
    func close() {
        turn += 1
        isOpen = false
        entries = []
        damaged = []
    }

    // MARK: - Writing

    @discardableResult
    func add(_ draft: PocketDraft) async throws -> PocketEntry.ID {
        guard draft.isComplete else { throw Problem.incomplete }
        try await makeKey()
        return try keep(new: .draft(draft))
    }

    /// Changes a draft that has not left.
    func change(_ id: PocketEntry.ID, to draft: PocketDraft) throws {
        guard draft.isComplete else { throw Problem.incomplete }
        var entry = try find(id)
        guard case .draft = entry.content else { throw Problem.notFound }
        guard entry.state == .kept, !entry.hasLeft else { throw Problem.hasLeft }
        entry.content = .draft(draft)
        try keep(entry)
    }

    /// Answers what the Mac has to know before it can propose a draft.
    func choose(_ value: String, for id: PocketEntry.ID) throws {
        var entry = try find(id)
        guard case .needsChoice(let choice) = entry.state, choice.options.contains(where: { $0.value == value })
        else { throw Problem.notFound }
        entry.pick = value
        entry.state = .kept
        try keep(entry)
    }

    /// Takes back something the Mac does not have, or clears something that is over.
    func remove(_ id: PocketEntry.ID) throws {
        switch try find(id).state {
        case .sending, .mayHaveRun(canAsk: true): throw Problem.hasLeft
        default: break
        }
        for name in names where Self.id(in: name) == id { try FileManager.default.removeItem(at: file(name)) }
        entries.removeAll { $0.id == id }
        look()
    }

    /// Drops the damaged ones, once the owner has read that they are lost.
    func clearUnreadable() {
        for name in damaged { try? FileManager.default.removeItem(at: file(name)) }
        damaged = []
        look()
    }

    /// Drops an outbox that nothing opens any more, once the owner has read that it is lost.
    func clearLost() {
        guard isLost else { return }
        for name in names { try? FileManager.default.removeItem(at: file(name)) }
        key.deleteKey()
        isLost = false
        look()
    }

    // MARK: - Deciding

    /// Whether a yes or a no to this proposal is on its way. Known also while the outbox is closed.
    func isDecided(_ intentId: String) -> Bool {
        let tag = Self.tag(of: intentId)
        return names.contains { Self.tag(in: $0) == tag }
    }

    /// Face ID over a proposal of the copy, exactly as it was checked and shown, and into the outbox with
    /// the signature. `original` is the email a forward passes on, which has to be read first.
    func approve(_ waiting: PocketWaiting, original: PocketItem? = nil, signer: OwnerSigner) async throws {
        guard let approval = waiting.approval, approval.kind != "confirm.field", approval.kind != "email.sort",
              let content = ApprovalContent(approval), ApprovalFacts(approval.prepared).held == nil
        else { throw Problem.unreadable }
        if approval.kind == "email.forward" {
            guard let original, original.body != nil, original.row.ref == content.message?.original?.documentId
            else { throw Problem.needsOriginal }
        }
        guard !isDecided(waiting.intentId) else { throw Problem.alreadyDecided }
        try await makeKey()
        let assertion = try await signer.sign(challenge: approval.challenge, reason: content.faceReason)
        // It may have been decided on another screen while Face ID was up.
        guard !isDecided(waiting.intentId) else { throw Problem.alreadyDecided }
        try keep(new: .decision(PocketDecision(
            intentId: approval.intentId, kind: approval.kind, title: content.title,
            signed: PocketDecision.Signed(
                nonce: approval.prepared.nonce, credentialId: assertion.credentialId,
                authenticatorData: assertion.authenticatorData, clientDataJSON: assertion.clientDataJSON,
                signature: assertion.signature),
            reason: nil)))
    }

    /// A no needs no Face ID, here as on the Mac.
    func turnDown(_ waiting: PocketWaiting, reason: RejectReason? = nil) async throws {
        guard !isDecided(waiting.intentId) else { throw Problem.alreadyDecided }
        try await makeKey()
        try keep(new: .decision(PocketDecision(
            intentId: waiting.intentId, kind: waiting.kind,
            title: waiting.approval.flatMap { ApprovalContent($0)?.title }, signed: nil, reason: reason?.rawValue)))
    }

    // MARK: - Sending

    /// Meets the gate, then sends what waits, in the order it was written. `seen` is the newest row of the
    /// gate's log this iPhone knows, and `remember` keeps the one that comes back.
    func send(
        to api: APIClient, as credentialId: String, seen: PocketHead?, remember: (PocketHead) async throws -> Void
    ) async -> Sending {
        guard isOpen, !isSending else { return .later }
        isSending = true
        defer { isSending = false }
        let gate = GateClient(api: api)
        var seen = seen
        if let stop = await meet(gate, seen: &seen, remember) { return stop }
        var hasDecided = false
        for id in entries.reversed().filter(\.state.goesOut).map(\.id) {
            var hasMetAgain = false
            sending: while true {
                // Closed, or taken back, while the one before was on its way.
                guard isOpen else { return .later }
                guard let entry = entries.first(where: { $0.id == id }), entry.state.goesOut else { break sending }
                switch await deliver(entry, to: api, as: credentialId) {
                case .stop(let sending): return sending
                case .over:
                    hasDecided = hasDecided || entry.decision != nil
                    break sending
                case .meetFirst:
                    // The gate has started since the two met. It decided nothing, so the same goes out again.
                    guard !hasMetAgain else { return .later }
                    hasMetAgain = true
                    if let stop = await meet(gate, seen: &seen, remember) { return stop }
                }
            }
        }
        // So that the row this iPhone keeps covers what was just decided.
        if hasDecided { _ = await meet(gate, seen: &seen, remember) }
        return .finished
    }

    /// Nil when the two have met, and otherwise why nothing more is sent.
    private func meet(
        _ gate: GateClient, seen: inout PocketHead?, _ remember: (PocketHead) async throws -> Void
    ) async -> Sending? {
        let unanswered = entries.filter { $0.hasLeft && $0.state.goesOut }.compactMap { $0.decision?.signed?.nonce }
        do {
            let meeting = try await gate.pocketMeet(seen: seen, unanswered: Array(unanswered.prefix(Self.mostUnanswered)))
            guard isOpen else { return .later }
            if !meeting.ok { try endSigned() }
            // Only now. Closed before this line, the app hears again that the gate went back.
            try await remember(meeting.head)
            seen = meeting.head
            return nil
        } catch APIError.http(status: 401, _) {
            return .sessionEnded
        } catch {
            return .later
        }
    }

    /// As many as the gate takes at once.
    private static let mostUnanswered = 200

    /// The gate runs from an older copy of its database, so no yes from before is sent. One that had left may
    /// have been done before the gate went back, and nothing can tell any more.
    private func endSigned() throws {
        for var entry in entries where entry.decision?.isApproval == true && entry.state.goesOut {
            entry.state = entry.hasLeft ? .mayHaveRun(canAsk: false) : .notRun(.restored)
            try keep(entry)
        }
    }

    private enum Answer: Equatable {
        case said(PocketEntry.State)
        /// Nothing arrived, or the Mac turned it away before it looked at it.
        case notTaken
        /// The gate has started since the two met, and decided nothing.
        case stale
        case signedOut
        /// No answer, or none that says what happened.
        case lost
    }

    private enum Delivery {
        case over, meetFirst
        case stop(Sending)
    }

    /// Sends one entry and writes down what came of it.
    private func deliver(_ before: PocketEntry, to api: APIClient, as credentialId: String) async -> Delivery {
        var entry = before
        func write(_ state: PocketEntry.State) -> Delivery {
            entry.state = state
            return (try? keep(entry)) == nil ? .stop(.later) : .over
        }
        if let signed = entry.decision?.signed, signed.credentialId != credentialId, !entry.hasLeft {
            return write(.notRun(.deviceRemoved))
        }
        // Written down first: the app can be closed before the answer comes.
        entry.state = .sending
        entry.hasLeft = true
        guard (try? keep(entry)) != nil else { return .stop(.later) }
        var answer = await post(entry, isRepeat: before.hasLeft, to: api)
        var wasLost = false
        if answer == .lost {
            wasLost = true
            // The Mac does each only once, so sending it again is how to ask what became of it.
            answer = await post(entry, isRepeat: true, to: api)
        }
        switch answer {
        case .said(let state): return write(state)
        case .notTaken, .stale, .signedOut:
            // The first of two may have arrived, whatever became of the second.
            if wasLost { _ = write(.mayHaveRun(canAsk: true)) } else { try? keep(before) }
            return answer == .stale ? .meetFirst : .stop(answer == .signedOut ? .sessionEnded : .later)
        case .lost:
            _ = write(.mayHaveRun(canAsk: true))
            return .stop(.later)
        }
    }

    private func post(_ entry: PocketEntry, isRepeat: Bool, to api: APIClient) async -> Answer {
        do {
            let reply = switch entry.content {
            case .draft(let draft):
                try await api.pocketPost(
                    "/api/core/pocket/drafts",
                    body: draft.body(id: entry.id, writtenAt: entry.writtenAt, pick: entry.pick), timeout: 60)
            case .decision(let decision): try await Self.post(decision, to: api)
            }
            switch reply.status {
            case 401: return .signedOut
            case 408, 425, 429: return .notTaken
            case 500...: return .lost
            default: break
            }
            return switch entry.content {
            case .draft: Self.answer(reply, about: entry.id)
            case .decision(let decision):
                await answer(reply, about: decision, isRepeat: isRepeat, gate: GateClient(api: api))
            }
        } catch APIError.unreachable {
            return .notTaken
        } catch {
            return .lost
        }
    }

    private static func post(_ decision: PocketDecision, to api: APIClient) async throws -> PocketReply {
        let path = GateClient.approvalPath(decision.intentId, "decision")
        guard let signed = decision.signed else {
            let reason = decision.reason.flatMap(RejectReason.init(rawValue:))
            return try await api.pocketPost(
                path, body: RejectBody(intentId: decision.intentId, reasonCode: reason), timeout: 30)
        }
        // The gate runs what was approved before it answers.
        return try await api.pocketPost(
            path, body: ApproveBody(
                intentId: decision.intentId, nonce: signed.nonce,
                assertion: DeviceAssertion(
                    credentialId: signed.credentialId, authenticatorData: signed.authenticatorData,
                    clientDataJSON: signed.clientDataJSON, signature: signed.signature)), timeout: 90)
    }

    // MARK: - What the Mac says

    private static func answer(_ reply: PocketReply, about id: String) -> Answer {
        switch reply.status {
        case 200..<300: break
        case 400, 409, 413, 422:
            return reply.code.map { .said(.refused($0)) } ?? .notTaken
        // Core does not take drafts now. It did nothing with this one.
        default: return .notTaken
        }
        guard let result = try? JSONDecoder().decode(PocketDraftResult.self, from: reply.data), result.id == id
        else { return .lost }
        switch result.status {
        case "proposed":
            guard let intentId = result.intentId else { return .lost }
            return .said(.proposed(PocketEntry.Proposed(
                intentId: intentId, newer: result.newer ?? 0, alsoWaiting: result.alsoWaiting ?? [])))
        case "needs_choice":
            guard let target = result.target, let options = result.options, !options.isEmpty else { return .lost }
            return .said(.needsChoice(PocketEntry.Choice(
                target: target, options: options.map { PocketEntry.Choice.Option(value: $0.value, label: $0.label) })))
        case "refused": return .said(.refused(result.reason ?? "refused"))
        default: return .lost
        }
    }

    private func answer(
        _ reply: PocketReply, about decision: PocketDecision, isRepeat: Bool, gate: GateClient
    ) async -> Answer {
        if (200..<300).contains(reply.status) {
            guard reply.body["intentId"]?.string == decision.intentId,
                  reply.body["state"]?.string == (decision.isApproval ? "approved" : "rejected")
            else { return .lost }
            guard decision.isApproval else { return .said(.done(execution: nil)) }
            if let execution = reply.body["execution"]?.string { return .said(.done(execution: execution)) }
            // It was done, and the gate does not say here how it ended. Its list of what stopped may.
            let stopped = try? await gate.activityNotRun().first { $0.id == decision.intentId }
            return .said(.done(execution: stopped?.outcome))
        }
        // Without a code it is not the gate that speaks.
        guard let code = reply.code else { return .notTaken }
        switch code {
        case "stale": return .stale
        case "lapsed": return .said(.lapsed)
        case "yes_ended":
            let reasons: [String: PocketEntry.NotRun] = [
                "copy_off": .copyOff, "device_revoked": .deviceRemoved, "restored": .restored,
            ]
            guard let reason = reply.detail("reason").flatMap({ reasons[$0] }) else { return .said(.refused("yes_ended")) }
            // Sent before without an answer, it may have run and the gate be a copy from before that.
            if reason == .restored, isRepeat { return .said(.mayHaveRun(canAsk: false)) }
            return .said(.notRun(reason))
        case "already_decided":
            var how = reply.detail("how")
            if how == nil {
                guard let steps = try? await gate.activityHistory(decision.intentId) else { return .lost }
                how = Self.how(steps)
            }
            switch how {
            case "approved": return .said(.approvedElsewhere)
            // A no that is sent twice finds itself.
            case "turned_down": return .said(!decision.isApproval && isRepeat ? .done(execution: nil) : .turnedDownElsewhere)
            case "edited": return .said(.replaced(by: reply.detail("replacedBy")))
            case "lapsed": return .said(.lapsed)
            default: return .said(.refused(how ?? "already_decided"))
            }
        default: return .said(.refused(code))
        }
    }

    /// How a proposal was decided, from the gate's record of its steps, in the words of its own answer.
    private static func how(_ steps: [ActivityStep]) -> String? {
        guard let last = steps.last, last.to != "pending", last.to != "proposed" else { return nil }
        guard last.to == "rejected" else { return "approved" }
        if last.reason == "edited" { return "edited" }
        if last.reason?.hasPrefix("lapsed") == true { return "lapsed" }
        return ["approver", "owner"].contains(last.actor) ? "turned_down" : "let_go"
    }

    // MARK: - Files

    // An entry's file is `<id>.<tag>.sealed` until it is over and `<id>.sealed` from then on. The tag is
    // "draft", or names the proposal a decision is about without saying which it is. So how many wait, and
    // whether a proposal has its answer, is known without Face ID.

    private var names: [String] { PocketFiles.names(in: folder).filter { $0.hasSuffix(".sealed") }.sorted() }

    private func file(_ name: String) -> URL { folder.appending(path: name) }

    private nonisolated static func id(in name: String) -> String { String(name.prefix { $0 != "." }) }

    private static func tag(in name: String) -> String? {
        let parts = name.split(separator: ".")
        return parts.count == 3 ? String(parts[1]) : nil
    }

    private static func tag(of intentId: String) -> String {
        String(PocketFormat.sha256(Data("eido.pocket.v1|decided|\(intentId)".utf8)).prefix(32))
    }

    private static func name(of entry: PocketEntry) -> String {
        if entry.state.isOver { return "\(entry.id).sealed" }
        return "\(entry.id).\(entry.decision.map { tag(of: $0.intentId) } ?? "draft").sealed"
    }

    private nonisolated static func info(_ id: String) -> Data { Data("eido.pocket.v1|draft|\(id)".utf8) }

    private nonisolated static func read(_ file: URL, with opener: any PocketOpener) -> PocketEntry? {
        let id = Self.id(in: file.lastPathComponent)
        guard let sealed = try? Data(contentsOf: file), let text = try? opener.open(sealed, info: info(id)),
              let entry = try? JSONDecoder().decode(PocketEntry.self, from: text), entry.id == id
        else { return nil }
        return entry
    }

    /// Counts what is there, and whether it can still be opened.
    func look() {
        let names = names
        count = names.count
        pending = names.filter { Self.tag(in: $0) != nil }.count
        isLost = !names.isEmpty && (isLost || !key.hasKey())
    }

    /// A key to seal to: the one there is, or a new one when nothing is sealed to an earlier one.
    private func makeKey() async throws {
        look()
        guard !isLost else { throw Problem.isLost }
        if !key.hasKey() { _ = try await key.createKey() }
    }

    private func find(_ id: PocketEntry.ID) throws -> PocketEntry {
        guard isOpen else { throw Problem.closed }
        guard let entry = entries.first(where: { $0.id == id }) else { throw Problem.notFound }
        return entry
    }

    @discardableResult
    private func keep(new content: PocketEntry.Content) throws -> PocketEntry.ID {
        let entry = PocketEntry(id: UUID().uuidString.lowercased(), writtenAt: now(), content: content)
        try keep(entry)
        return entry.id
    }

    /// On disk first, so nothing on screen is said to be kept that is not.
    private func keep(_ entry: PocketEntry) throws {
        let sealed = try PocketSeal.seal(
            JSONEncoder().encode(entry), info: Self.info(entry.id), to: key.publicKey())
        let name = Self.name(of: entry)
        try PocketFiles.write(sealed, to: file(name))
        for other in names where other != name && Self.id(in: other) == entry.id {
            try? FileManager.default.removeItem(at: file(other))
        }
        if let place = entries.firstIndex(where: { $0.id == entry.id }) {
            entries[place] = entry
        } else if isOpen {
            entries.insert(entry, at: 0)
        }
        look()
    }
}
