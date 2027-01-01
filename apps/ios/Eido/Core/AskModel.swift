import Foundation
import Observation

/// The typed Ask thread. A question is pending until core starts to write; the text then shows as
/// it arrives. That text is provisional: core checks the finished answer (citations, counts) and
/// sends it last, and it replaces the text. The thread lives in memory only and is dropped when
/// the session ends; on the next unlock `restore()` reads the most recent thread back from core.
@MainActor
@Observable
final class AskModel {
    static let maxQuestionLength = 2000

    enum Failure: Equatable {
        /// No connection to the Mac.
        case offline
        /// Core answered with an error, or with something that is not an answer.
        case modelUnavailable
        /// Core turned the request away although the gate session is still open.
        case refused
        /// The question was sent and no clear answer came back, so a change it asked for may have been made.
        case unclear
    }

    enum State: Equatable {
        case pending
        /// The text written so far, not yet checked. Replaced by the answer, or dropped by a failure.
        case streaming(String)
        case answered(AskAnswer)
        /// An answer read back from a stored thread: its text, and the line that says who read the
        /// owner's items for it. Core keeps no citations or counts with a stored turn, so none are
        /// shown.
        case restored(String, readers: String? = nil)
        case failed(Failure)
        /// The owner stopped it. The Mac may have made a change it asked for before that.
        case stopped

        /// Waiting for the answer, with or without text to show.
        var isWorking: Bool {
            switch self {
            case .pending, .streaming: true
            case .answered, .restored, .failed, .stopped: false
            }
        }
    }

    /// Where one follow-up proposal stands. Proposing approves nothing: that is a step of its own.
    enum Proposal: Equatable {
        case proposing
        /// The gate stored the intent with this id, and it waits for the owner.
        case waiting(String)
        /// The gate ran the intent with this id on its own policy.
        case ran(String)
        /// The proposal could not be confirmed. It may still have reached the gate, so the owner
        /// checks Activity; there is no retry that could propose it twice.
        case failed
    }

    /// A question that was a request for a change, and where it stands.
    struct Request: Equatable {
        enum Step: Equatable {
            case sending
            case answered(ProposalResult)
            case failed(String)
            /// No clear answer came back, so it may have gone through.
            case unclear
        }

        var step: Step
        /// What the owner picked so far, so a request that core asks about twice keeps both.
        var connector: String?
        var picks = ProposalPicks()
    }

    struct Entry: Identifiable, Equatable {
        let id = UUID()
        /// The question's own name on the Mac, by which it is stopped. Trying again keeps it, so core
        /// never carries out one question twice.
        let askId = UUID().uuidString.lowercased()
        let question: String
        var state: State
        /// The state of each follow-up of an answered turn, by its position in the answer.
        var proposals: [Int: Proposal] = [:]
        /// Set when the answer says what came of a request.
        var request: Request?
        /// What the search found, shown while the answer is on its way.
        var found: [AskFoundItem] = []
        /// The owner said it and did not type it. It stays so when it is asked again.
        var isSpoken = false
        /// Every word of it was typed in the message box. Nothing is saved from any other.
        var isTyped = false
        /// Where taking back what it saved stands, by the memory's id.
        var undos: [String: Undo] = [:]
        /// The routine drafted from it was turned on.
        var routineIsOn = false
    }

    enum Undo: Equatable, Sendable { case undoing, undone, changed, failed }

    private(set) var entries: [Entry] = []
    var draft = "" {
        didSet { typed.changed(from: oldValue, to: draft) }
    }
    /// Whether what is in the box was typed there.
    private(set) var typed = TypedWords()

    private let core: CoreClient
    /// The AIs outside eido that the owner agreed to on this iPhone. Core asks no other.
    private let agreed: @MainActor () -> [String]
    private let onRefused: () async -> Bool
    /// Called when a request may have put something in line.
    @ObservationIgnored var onProposed: (@MainActor () -> Void)?
    /// The answers still being read, by question.
    @ObservationIgnored private var tasks: [Entry.ID: Task<Void, Never>] = [:]
    /// Who waits for what became of a spoken question.
    @ObservationIgnored private var waiters: [Entry.ID: CheckedContinuation<Void, Never>] = [:]
    /// How long the answer to a stopped question is still heard, for a change that got through.
    private let lateAnswer: Duration
    /// The restored thread, which later questions continue. Nil: core's default thread.
    private var threadId: String?
    private var restoreStarted = false

    /// - Parameter onRefused: called when core answers 401 or 403. It checks the gate session; when
    ///   that has ended the app goes to the unlock screen. Returns true in that case.
    init(
        core: CoreClient, lateAnswer: Duration = .seconds(3), agreed: @escaping @MainActor () -> [String] = { [] },
        onRefused: @escaping () async -> Bool
    ) {
        self.core = core
        self.agreed = agreed
        self.lateAnswer = lateAnswer
        self.onRefused = onRefused
    }

    /// Puts words in the box that the owner did not type there.
    func put(_ words: String) {
        draft = words
        typed.putByApp()
    }

    var isPending: Bool {
        entries.contains { $0.state.isWorking }
    }

    var trimmedDraft: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var canSend: Bool {
        !isPending && !trimmedDraft.isEmpty && trimmedDraft.count <= Self.maxQuestionLength
    }

    var isOverLimit: Bool {
        trimmedDraft.count > Self.maxQuestionLength
    }

    /// Reads the most recent thread back from core, once per session. An empty list, a failed read
    /// or a thread that has no answered turns leaves the thread empty; nothing is made up. Turns
    /// the owner has already typed win: the restored thread is dropped when the thread is no longer
    /// empty by the time it arrives.
    func restore() async {
        guard !restoreStarted else { return }
        restoreStarted = true
        do {
            guard let latest = try await core.conversations(limit: 1).first else { return }
            let thread = try await core.conversation(id: latest.id)
            guard !Task.isCancelled, entries.isEmpty else { return }
            threadId = latest.id
            entries = Self.entries(from: thread.turns)
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            _ = await onRefused()
        } catch {
            // The thread stays empty. A cancelled read may start again when the screen returns.
            if Task.isCancelled { restoreStarted = false }
        }
    }

    /// Continues a stored chat: its questions take the place of those on screen, and the next one
    /// goes to it. False while an answer is still coming.
    func resume(_ conversation: Conversation) -> Bool {
        guard !isPending else { return false }
        restoreStarted = true
        threadId = conversation.id
        entries = Self.entries(from: conversation.turns)
        return true
    }

    /// Pairs each user turn with the assistant turn that answers it. A question with no answer, an
    /// answer with no question and digest turns are left out.
    static func entries(from turns: [Conversation.Turn]) -> [Entry] {
        var restored: [Entry] = []
        var question: String?
        for turn in turns {
            switch turn.role {
            case .user:
                question = turn.text
            case .assistant:
                guard let asked = question else { continue }
                restored.append(Entry(
                    question: asked,
                    state: .restored(turn.text, readers: AskPresentation.readers(of: turn))))
                question = nil
            case .summary:
                continue
            }
        }
        return restored
    }

    func send() {
        guard canSend else { return }
        var entry = Entry(question: trimmedDraft, state: .pending)
        entry.isTyped = typed.isTyped
        draft = ""
        entries.append(entry)
        run(entry.id)
    }

    /// Asks a question the owner spoke and waits for the outcome. The question joins the thread
    /// like a typed one. Returns nil when another question is pending.
    func sendSpoken(_ question: String) async -> State? {
        guard !isPending, !question.isEmpty, question.count <= Self.maxQuestionLength else { return nil }
        let entry = Entry(question: question, state: .pending, isSpoken: true)
        entries.append(entry)
        run(entry.id)
        await withCheckedContinuation { waiters[entry.id] = $0 }
        return entries.first { $0.id == entry.id }?.state
    }

    /// Proposes follow-up `index` of an answered turn to core, once. The intent waits in the gate
    /// until the owner approves it with Face ID, unless the gate's own policy runs it.
    func propose(_ id: Entry.ID, followUp index: Int) async {
        guard let position = entries.firstIndex(where: { $0.id == id }),
              case .answered(let answer) = entries[position].state,
              AskPresentation.followUps(of: answer).indices.contains(index),
              entries[position].proposals[index] == nil
        else { return }
        let followUp = AskPresentation.followUps(of: answer)[index]
        entries[position].proposals[index] = .proposing
        let outcome: Proposal
        do {
            let result = try await core.propose(followUp.intent)
            outcome = AskPresentation.outcome(of: result)
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            _ = await onRefused()
            outcome = .failed
        } catch {
            outcome = .failed
        }
        // The thread may have been dropped while the request ran.
        guard let current = entries.firstIndex(where: { $0.id == id }) else { return }
        entries[current].proposals[index] = outcome
    }

    /// Sends a question again that was not answered, unless it may have changed something.
    func retry(_ id: Entry.ID) {
        guard !isPending, let index = entries.firstIndex(where: { $0.id == id }),
              case .failed(let failure) = entries[index].state, failure != .unclear
        else { return }
        entries[index].state = .pending
        entries[index].found = []
        run(id)
    }

    /// Stops the pending question, here and on the Mac. It stays in the thread, because a change it
    /// asked for may have been made before the stop arrived. When one was, the Mac still sends its
    /// answer, so that is heard for a moment longer.
    func cancel() {
        guard let index = entries.firstIndex(where: { $0.state.isWorking }) else { return }
        entries[index].state = .stopped
        entries[index].found = []
        let id = entries[index].id
        let askId = entries[index].askId
        waiters.removeValue(forKey: id)?.resume()
        Task { [core, weak self] in
            await core.stopAsk(askId)
            self?.onProposed?()
        }
        Task { [lateAnswer, weak self] in
            try? await Task.sleep(for: lateAnswer)
            self?.tasks[id]?.cancel()
        }
    }

    /// The session is over. The question goes on at the Mac, where its answer is kept.
    func drop() {
        for task in tasks.values { task.cancel() }
    }

    /// Adds streamed text to the entry that is still waiting. A late piece for an entry that was
    /// stopped or answered is dropped.
    private func append(_ text: String, to id: Entry.ID) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        switch entries[index].state {
        case .pending: entries[index].state = .streaming(text)
        case .streaming(let shown): entries[index].state = .streaming(shown + text)
        case .answered, .restored, .failed, .stopped: break
        }
    }

    private func run(_ id: Entry.ID) {
        guard let entry = entries.first(where: { $0.id == id }) else { return }
        let threadId = threadId
        let outside = agreed()
        tasks[id] = Task { [core] in
            defer {
                tasks[id] = nil
                waiters.removeValue(forKey: id)?.resume()
            }
            let state: State
            do {
                let answer = try await core.ask(
                    entry.question, conversationId: threadId, spoken: entry.isSpoken,
                    typed: entry.isTyped, askId: entry.askId,
                    outside: outside,
                    onText: { [weak self] text in self?.append(text, to: id) },
                    onFound: { [weak self] items in self?.show(items, for: id) })
                state = .answered(answer)
            } catch is CancellationError {
                return
            } catch APIError.unreachable {
                state = .failed(.offline)
            } catch APIError.http(let status, _) where status == 401 || status == 403 {
                // When the gate session ended the app goes to the unlock screen and drops this
                // thread; otherwise core refused this request on its own.
                _ = await onRefused()
                state = .failed(.refused)
            } catch let error where APIError.isUnclear(error) {
                state = .failed(.unclear)
            } catch {
                state = .failed(.modelUnavailable)
            }
            guard !Task.isCancelled, let index = entries.firstIndex(where: { $0.id == id }) else { return }
            // A stopped question changes only when what came of it is known.
            if entries[index].state == .stopped { guard case .answered = state else { return } }
            entries[index].state = state
            entries[index].found = []
            if case .answered(let answer) = state, let result = answer.proposalResult {
                entries[index].request = Request(step: .answered(result))
                if !result.intents.isEmpty { onProposed?() }
            }
            if state == .failed(.unclear) { onProposed?() }
        }
    }

    private func show(_ items: [AskFoundItem], for id: Entry.ID) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state.isWorking else { return }
        entries[index].found = items
    }

    // MARK: What a turn saved

    /// Takes back one memory an answer saved, once.
    func takeBack(_ id: Entry.ID, _ item: AskRemembered) async {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        let before = entries[index].undos[item.id]
        guard before == nil || before == .failed else { return }
        entries[index].undos[item.id] = .undoing
        let outcome: Undo
        do {
            switch try await core.takeBack(item) {
            case .done: outcome = .undone
            case .changed: outcome = .changed
            case .refused:
                _ = await onRefused()
                outcome = .failed
            case .failed: outcome = .failed
            }
        } catch {
            outcome = .failed
        }
        guard let current = entries.firstIndex(where: { $0.id == id }) else { return }
        entries[current].undos[item.id] = outcome
    }

    func routineTurnedOn(_ id: Entry.ID) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        entries[index].routineIsOn = true
    }

    // MARK: Requests

    /// Answers core's question about a request, by sending the request again with the pick.
    func choose(_ id: Entry.ID, _ value: String) async {
        guard let entry = entries.first(where: { $0.id == id }), var request = entry.request,
              case .answered(let result) = request.step, let asked = ProposalQuestion(result)
        else { return }
        switch asked.target {
        case .connector: request.connector = value
        case .appleCalendar: request.picks.appleCalendar = value
        case .appleReminderList: request.picks.appleReminderList = value
        case .thingsList: request.picks.thingsList = value
        }
        let body = ProposalRequestBody(
            text: entry.question, connector: request.connector, picks: request.picks.isEmpty ? nil : request.picks,
            spoken: entry.isSpoken ? true : nil)
        await carryOut(id, request) { core in try await core.requestProposals(body) }
    }

    /// Proposes the owner's words as a to-do in Things, with no model reading them.
    func keepAsTodo(_ id: Entry.ID) async {
        guard let entry = entries.first(where: { $0.id == id }), let request = entry.request,
              case .answered(let result) = request.step, ProposalWords.nothing(result) != nil
        else { return }
        let todo = Self.todoAsWritten(entry.question)
        await carryOut(id, request) { core in
            let made = try await core.propose(["kind": "things.add_todo", "args": todo])
            let intent = ProposalResult.Intent(
                intentId: made.id, kind: "things.add_todo", title: todo["title"]?.string, state: made.state, reason: nil)
            return ProposalResult(status: "proposed", intents: [intent], reason: nil, connectors: nil, choice: nil)
        }
    }

    /// The first line is the title and the rest are the notes. A first line too long for a title is
    /// cut there and kept whole in the notes.
    static func todoAsWritten(_ text: String) -> JSONValue {
        let most = 500
        let written = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let first = String(written.prefix { !$0.isNewline }).trimmingCharacters(in: .whitespaces)
        let rest = written.drop { !$0.isNewline }.trimmingCharacters(in: .whitespacesAndNewlines)
        // The gate counts a title in UTF-16 units, as JavaScript does.
        let isLong = first.utf16.count > most
        var title = first
        while title.utf16.count > most { title.removeLast() }
        let notes = isLong ? written : rest
        return notes.isEmpty
            ? ["title": .string(title)] : ["title": .string(title), "notes": .string(notes)]
    }

    private func carryOut(
        _ id: Entry.ID, _ request: Request, _ step: @MainActor (CoreClient) async throws -> ProposalResult
    ) async {
        set(id, request, .sending)
        do {
            set(id, request, .answered(try await step(core)))
        } catch {
            if LoadProblem(error) == .refused { _ = await onRefused() }
            set(id, request, APIError.isUnclear(error) ? .unclear : .failed(ProposalWords.failure(error)))
        }
        onProposed?()
    }

    private func set(_ id: Entry.ID, _ request: Request, _ step: Request.Step) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        var request = request
        request.step = step
        entries[index].request = request
    }
}
