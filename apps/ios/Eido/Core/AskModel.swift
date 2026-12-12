import Foundation
import Observation

/// The typed Ask thread. Core answers a question in one JSON response, so a question is pending
/// until the whole answer arrives, then shows at once. The thread lives in memory only and is
/// dropped when the session ends.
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
    }

    enum State: Equatable {
        case pending
        case answered(AskAnswer)
        case failed(Failure)
    }

    struct Entry: Identifiable, Equatable {
        let id = UUID()
        let question: String
        var state: State
    }

    private(set) var entries: [Entry] = []
    var draft = ""

    private let core: CoreClient
    private let onRefused: () async -> Bool
    private var task: Task<Void, Never>?

    /// - Parameter onRefused: called when core answers 401 or 403. It checks the gate session; when
    ///   that has ended the app goes to the unlock screen. Returns true in that case.
    init(core: CoreClient, onRefused: @escaping () async -> Bool) {
        self.core = core
        self.onRefused = onRefused
    }

    var isPending: Bool {
        entries.contains { $0.state == .pending }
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

    func send() {
        guard canSend else { return }
        let entry = Entry(question: trimmedDraft, state: .pending)
        draft = ""
        entries.append(entry)
        run(entry.id)
    }

    /// Asks a question the owner spoke and waits for the outcome. The question joins the thread
    /// like a typed one. Returns nil when another question is pending, or when this one was
    /// cancelled before it was answered.
    func sendSpoken(_ question: String) async -> State? {
        guard !isPending, !question.isEmpty, question.count <= Self.maxQuestionLength else { return nil }
        let entry = Entry(question: question, state: .pending)
        entries.append(entry)
        run(entry.id)
        await task?.value
        return entries.first { $0.id == entry.id }?.state
    }

    func retry(_ id: Entry.ID) {
        guard !isPending, let index = entries.firstIndex(where: { $0.id == id }) else { return }
        entries[index].state = .pending
        run(id)
    }

    /// Stops waiting for the pending answer and takes the question back out of the thread.
    func cancel() {
        task?.cancel()
        task = nil
        entries.removeAll { $0.state == .pending }
    }

    private func run(_ id: Entry.ID) {
        guard let question = entries.first(where: { $0.id == id })?.question else { return }
        task = Task { [core] in
            let state: State
            do {
                state = .answered(try await core.ask(question))
            } catch is CancellationError {
                return
            } catch APIError.unreachable {
                state = .failed(.offline)
            } catch APIError.http(let status, _) where status == 401 || status == 403 {
                // When the gate session ended the app goes to the unlock screen and drops this
                // thread; otherwise core refused this request on its own.
                _ = await onRefused()
                state = .failed(.refused)
            } catch {
                state = .failed(.modelUnavailable)
            }
            guard !Task.isCancelled, let index = entries.firstIndex(where: { $0.id == id }) else { return }
            entries[index].state = state
        }
    }
}
