import CryptoKit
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
    /// The copy it was read in. Its nonce lives as long as that one.
    let generation: Int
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

    enum State: Codable, Equatable, Sendable {
        /// For the Mac to be back.
        case waiting
        /// The Mac has to know one thing first. `choose` sends it on.
        case needsChoice(Choice)
        /// A draft arrived. It is a proposal now and waits for a yes, or has gone on from there.
        case sent(intentId: String)
        /// A decision arrived. For a yes, `execution` says how the change ended (`DecisionResult.Execution`),
        /// and is nil where there was nothing to run.
        case done(execution: String?)
        /// It had been decided, changed or taken back before this arrived. This changed nothing.
        case decidedElsewhere
        /// It waited too long, or its event had begun, so nothing was done.
        case lapsed
        /// The copy it was signed in was turned off, and the signature with it. It still waits on the Mac.
        case copyOff
        /// The Mac turned it down, by its code. Nothing was done.
        case refused(String)

        var isOver: Bool {
            switch self {
            case .waiting, .needsChoice: false
            default: true
            }
        }
    }

    /// Made here, and the same each time it is sent.
    let id: String
    let writtenAt: Date
    var content: Content
    var state = State.waiting
    /// It was sent and no clear answer came back, so the Mac may have it. It is sent again as it was:
    /// the Mac does each only once.
    var mayHaveArrived = false
    var pick: String?
}

/// What was written and decided on this iPhone while the Mac was away.
///
/// Each entry is a file of its own, sealed with a key this iPhone made for itself, and that key is sealed
/// to the copy key. So it opens with the same Face ID as the copy, and turning the copy off loses none of
/// it. An entry ends in a state that says what became of it, and stays until the owner clears it.
@MainActor
@Observable
final class PocketOutbox {
    enum Problem: Error, Equatable {
        /// The draft lacks something or is too long.
        case incomplete
        /// The proposal can't be shown in full, so it can't be approved here.
        case unreadable
        /// A forward passes on an email that has to be on screen first.
        case needsOriginal
        /// This proposal was decided here already.
        case alreadyDecided
        /// The Mac may have it, so it can't be changed or taken back any more.
        case mayHaveArrived
        case notFound
    }

    /// How a round of sending ended.
    enum Sending: Equatable, Sendable {
        case finished
        /// The Mac did not answer, or could not take it now. The rest waits.
        case later
        case sessionEnded
    }

    /// The newest first.
    private(set) var entries: [PocketEntry] = []
    /// Entries whose files are damaged. They can only be cleared.
    private(set) var unreadable = 0
    private(set) var isSending = false

    private let folder: URL
    private let now: @Sendable () -> Date
    private var key: SymmetricKey?
    private var lost: [URL] = []

    /// How many entries there are, opened or not.
    nonisolated static func count(in folder: URL) -> Int { files(in: folder).count }

    private nonisolated static func files(in folder: URL) -> [String] {
        PocketFiles.names(in: folder).filter { $0.hasSuffix(".\(ending)") }
    }

    private static let info = Data("eido.pocket.v1|outbox".utf8)
    private nonisolated static let ending = "sealed"

    /// `point` is the copy key's own public point. The first time, a new key is made and sealed to it.
    /// Throws `PocketError.notOurs` when the entries here were sealed with a key that this one does not
    /// open, as after Face ID was set up anew. Nothing is dropped then: `count` says how many there are.
    init(
        folder: URL, point: Data, opener: any PocketOpener, now: @escaping @Sendable () -> Date = { Date() }
    ) throws {
        self.folder = folder
        self.now = now
        let files = Self.files(in: folder)
        let keyFile = folder.appending(path: "key")
        if FileManager.default.fileExists(atPath: keyFile.path) {
            do {
                key = SymmetricKey(data: try opener.open(try Data(contentsOf: keyFile), info: Self.info))
            } catch PocketError.notOurs where files.isEmpty {
                // It opened nothing, so nothing is lost with it.
            }
        }
        if key == nil {
            let fresh = SymmetricKey(size: .bits256)
            let sealed = try PocketSeal.seal(fresh.withUnsafeBytes { Data($0) }, info: Self.info, to: point)
            try PocketFiles.write(sealed, to: keyFile)
            key = fresh
        }
        for name in files {
            let file = folder.appending(path: name)
            if let entry = read(file) { entries.append(entry) } else { lost.append(file) }
        }
        unreadable = lost.count
        entries.sort { ($0.writtenAt, $0.id) > ($1.writtenAt, $1.id) }
    }

    /// How many still have to reach the Mac.
    var waiting: Int { entries.filter { !$0.state.isOver }.count }

    /// Drops the key and everything read with it. The files stay.
    func close() {
        key = nil
        entries = []
    }

    /// What was decided here about a proposal, while it is still in the outbox.
    func decision(about intentId: String) -> PocketEntry? {
        entries.first { entry in
            if case .decision(let decision) = entry.content { decision.intentId == intentId } else { false }
        }
    }

    // MARK: - Writing

    @discardableResult
    func add(_ draft: PocketDraft) throws -> PocketEntry {
        guard draft.isComplete else { throw Problem.incomplete }
        return try keep(new: .draft(draft))
    }

    /// Changes a draft that has not left.
    func change(_ id: PocketEntry.ID, to draft: PocketDraft) throws {
        guard draft.isComplete else { throw Problem.incomplete }
        var entry = try unsent(id)
        guard case .draft = entry.content else { throw Problem.notFound }
        entry.content = .draft(draft)
        entry.state = .waiting
        entry.pick = nil
        try keep(entry)
    }

    /// Answers what the Mac has to know before it can propose a draft.
    func choose(_ value: String, for id: PocketEntry.ID) throws {
        var entry = try find(id)
        guard case .needsChoice(let choice) = entry.state, choice.options.contains(where: { $0.value == value })
        else { throw Problem.notFound }
        entry.pick = value
        entry.state = .waiting
        try keep(entry)
    }

    /// Takes back something that has not left, or clears something that is over.
    func remove(_ id: PocketEntry.ID) throws {
        let entry = try find(id)
        if !entry.state.isOver { _ = try unsent(id) }
        try FileManager.default.removeItem(at: file(id))
        entries.removeAll { $0.id == id }
    }

    /// Drops what can't be opened any more, once the owner has read that it is lost.
    func clearUnreadable() {
        for file in lost { try? FileManager.default.removeItem(at: file) }
        lost = []
        unreadable = 0
    }

    // MARK: - Deciding

    /// Face ID over a proposal of the copy, exactly as it was checked and shown, and into the outbox with
    /// the signature. `original` is the email a forward passes on, which has to be read first.
    func approve(_ waiting: PocketWaiting, original: PocketItem? = nil, signer: OwnerSigner) async throws {
        guard let approval = waiting.approval, approval.kind != "confirm.field",
              let content = ApprovalContent(approval)
        else { throw Problem.unreadable }
        guard decision(about: waiting.intentId) == nil else { throw Problem.alreadyDecided }
        if approval.kind == "email.forward" {
            guard let original, original.body != nil, original.row.ref == approval.args["messageId"]?.string
            else { throw Problem.needsOriginal }
        }
        let assertion = try await signer.sign(challenge: approval.challenge, reason: content.faceReason)
        // It may have been decided on another screen while Face ID was up.
        guard decision(about: waiting.intentId) == nil else { throw Problem.alreadyDecided }
        try keep(new: .decision(PocketDecision(
            intentId: approval.intentId, kind: approval.kind, title: content.title, generation: waiting.generation,
            signed: PocketDecision.Signed(
                nonce: approval.prepared.nonce, credentialId: assertion.credentialId,
                authenticatorData: assertion.authenticatorData, clientDataJSON: assertion.clientDataJSON,
                signature: assertion.signature),
            reason: nil)))
    }

    /// A no needs no Face ID, here as on the Mac.
    func turnDown(_ waiting: PocketWaiting, reason: RejectReason? = nil) throws {
        guard decision(about: waiting.intentId) == nil else { throw Problem.alreadyDecided }
        try keep(new: .decision(PocketDecision(
            intentId: waiting.intentId, kind: waiting.kind,
            title: waiting.approval.flatMap { ApprovalContent($0)?.title }, generation: waiting.generation,
            signed: nil, reason: reason?.rawValue)))
    }

    // MARK: - Sending

    /// Sends what waits, in the order it was written, with an open session. `generation` is the copy that
    /// is on now. One that gets no clear answer stays and is sent again: the Mac does each only once.
    func send(gate: GateClient, core: CoreClient, generation: Int?) async -> Sending {
        guard !isSending else { return .later }
        isSending = true
        defer { isSending = false }
        for id in entries.reversed().filter({ $0.state == .waiting }).map(\.id) {
            // Closed, or taken back, while the one before was on its way.
            guard key != nil else { return .later }
            guard var entry = entries.first(where: { $0.id == id }), entry.state == .waiting else { continue }
            let hadLeft = entry.mayHaveArrived
            do {
                // Written down first: the app can be closed before the answer comes.
                entry.mayHaveArrived = true
                try keep(entry)
                switch entry.content {
                case .draft(let draft): entry.state = try await send(draft, entry, core: core)
                case .decision(let decision):
                    entry.state = try await send(decision, hadLeft: hadLeft, gate: gate, generation: generation)
                }
                entry.mayHaveArrived = false
                try keep(entry)
            } catch APIError.http(status: 401, _) {
                // Turned away at the door, so it did not arrive this time.
                entry.mayHaveArrived = hadLeft
                try? keep(entry)
                return .sessionEnded
            } catch {
                return .later
            }
        }
        return .finished
    }

    private func send(_ draft: PocketDraft, _ entry: PocketEntry, core: CoreClient) async throws -> PocketEntry.State {
        let result: PocketDraftResult
        do {
            result = try await core.api.post(
                "/api/core/pocket/drafts", body: draft.body(id: entry.id, writtenAt: entry.writtenAt, pick: entry.pick),
                timeout: 60)
        } catch APIError.http(let status, let code) where [400, 409, 413, 422].contains(status) {
            // Core refuses a draft in its answer. Any other status says nothing about the draft itself.
            return .refused(code ?? "refused")
        }
        guard result.id == entry.id else { throw APIError.invalidResponse }
        switch (result.status, result.intentId, result.target, result.options) {
        case ("proposed", let intentId?, _, _): return .sent(intentId: intentId)
        case ("needs_choice", _, let target?, let options?):
            return .needsChoice(PocketEntry.Choice(
                target: target, options: options.map { PocketEntry.Choice.Option(value: $0.value, label: $0.label) }))
        case ("refused", _, _, _): return .refused(result.reason ?? "refused")
        default: throw APIError.invalidResponse
        }
    }

    private func send(
        _ decision: PocketDecision, hadLeft: Bool, gate: GateClient, generation: Int?
    ) async throws -> PocketEntry.State {
        do {
            let result: DecisionResult
            if let signed = decision.signed {
                result = try await gate.decide(ApproveBody(
                    intentId: decision.intentId, nonce: signed.nonce,
                    assertion: DeviceAssertion(
                        credentialId: signed.credentialId, authenticatorData: signed.authenticatorData,
                        clientDataJSON: signed.clientDataJSON, signature: signed.signature)))
            } else {
                result = try await gate.decide(RejectBody(
                    intentId: decision.intentId, reasonCode: decision.reason.flatMap(RejectReason.init(rawValue:))))
            }
            guard result.intentId == decision.intentId, (result.state == .approved) == decision.isApproval
            else { throw APIError.invalidResponse }
            return .done(execution: result.execution?.rawValue)
        } catch APIError.http(let status, let code) where Self.isAnswer(status) {
            // The gate says no in few words, so its record of the proposal says what happened.
            return Self.ending(
                of: decision, code: code ?? "refused", steps: try await gate.activityHistory(decision.intentId),
                hadLeft: hadLeft, generation: generation)
        }
    }

    /// A 4xx that says something about the entry itself. The others pass: signed out, too many, timed out.
    private static func isAnswer(_ status: Int) -> Bool {
        (400..<500).contains(status) && ![401, 408, 425, 429].contains(status)
    }

    /// What a decision that the gate did not take came to, from the steps of its proposal.
    static func ending(
        of decision: PocketDecision, code: String, steps: [ActivityStep], hadLeft: Bool, generation: Int?
    ) -> PocketEntry.State {
        // Undoing it later adds a step that says "executed" again.
        guard let last = steps.last else { return .decidedElsewhere }
        let isOwner = steps.contains { ["approver", "owner"].contains($0.actor) && ["approved", "rejected"].contains($0.to) }
        switch last.to {
        case "proposed", "pending":
            // It still waits, so what the gate did not take is the signature.
            return decision.isApproval && decision.generation != generation ? .copyOff : .refused(code)
        case "rejected", "failed":
            if last.reason?.hasPrefix("lapsed") == true { return .lapsed }
            if last.reason == "closed" || last.reason == "approval_mismatch" { return .refused(last.reason ?? code) }
            if last.to == "failed", decision.isApproval, hadLeft, isOwner { return .done(execution: "failed") }
            if last.to == "rejected", !decision.isApproval, hadLeft, isOwner { return .done(execution: nil) }
            return .decidedElsewhere
        default:
            // Approved and on its way, or done: by the same decision, if it had left before.
            guard decision.isApproval, hadLeft, isOwner else { return .decidedElsewhere }
            return .done(execution: last.to == "executed" ? "executed" : "running")
        }
    }

    // MARK: - Files

    private func file(_ id: PocketEntry.ID) -> URL { folder.appending(path: "\(id).\(Self.ending)") }

    private static func aad(_ id: String) -> Data { Data("eido.pocket.v1|outbox|\(id)".utf8) }

    private func read(_ file: URL) -> PocketEntry? {
        let id = file.deletingPathExtension().lastPathComponent
        guard let key, let data = try? Data(contentsOf: file), let box = try? AES.GCM.SealedBox(combined: data),
              let text = try? AES.GCM.open(box, using: key, authenticating: Self.aad(id)),
              let entry = try? JSONDecoder().decode(PocketEntry.self, from: text), entry.id == id
        else { return nil }
        return entry
    }

    private func find(_ id: PocketEntry.ID) throws -> PocketEntry {
        guard let entry = entries.first(where: { $0.id == id }) else { throw Problem.notFound }
        return entry
    }

    private func unsent(_ id: PocketEntry.ID) throws -> PocketEntry {
        let entry = try find(id)
        guard !entry.state.isOver else { throw Problem.notFound }
        guard !entry.mayHaveArrived else { throw Problem.mayHaveArrived }
        return entry
    }

    @discardableResult
    private func keep(new content: PocketEntry.Content) throws -> PocketEntry {
        let entry = PocketEntry(id: UUID().uuidString.lowercased(), writtenAt: now(), content: content)
        try keep(entry)
        return entry
    }

    /// On disk first, so nothing on screen is said to be kept that is not.
    private func keep(_ entry: PocketEntry) throws {
        guard let key else { throw PocketError.closed }
        let sealed = try AES.GCM.seal(JSONEncoder().encode(entry), using: key, authenticating: Self.aad(entry.id))
        guard let data = sealed.combined else { throw PocketError.unreadable }
        try PocketFiles.write(data, to: file(entry.id))
        if let place = entries.firstIndex(where: { $0.id == entry.id }) {
            entries[place] = entry
        } else {
            entries.insert(entry, at: 0)
        }
    }
}
