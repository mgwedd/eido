import Foundation
import Observation
import SwiftUI

/// Why a read did not give an answer.
enum LoadProblem: Equatable, Sendable {
    /// No answer from the Mac: offline, off the tailnet, or a timeout.
    case offline
    /// The server turned the read away. When the session ended, the app is already at the unlock screen.
    case refused
    case failed

    init(_ error: any Error) {
        switch error {
        case APIError.unreachable: self = .offline
        case APIError.http(let status, _) where status == 401 || status == 403: self = .refused
        default: self = .failed
        }
    }

    var message: String {
        switch self {
        case .offline: "Can't reach your Mac."
        case .refused: "eido turned this down."
        case .failed: "This could not be loaded."
        }
    }
}

/// One thing read from the Mac, kept in memory only. A failed read keeps the last answer, so the
/// screen can say how old it is instead of going blank.
@MainActor
@Observable
final class Loader<Value> {
    private(set) var value: Value?
    private(set) var readAt: Date?
    private(set) var problem: LoadProblem?
    private(set) var isLoading = false
    /// The answer is taking long enough to say so.
    private(set) var isSlow = false

    private let fetch: @MainActor () async throws -> Value
    private let onRefused: @MainActor () async -> Bool
    private let slowAfter: Duration
    /// Bumped by every read, so an answer that a newer read overtook is dropped.
    private var generation = 0

    init(
        slowAfter: Duration = .seconds(3), onRefused: @escaping @MainActor () async -> Bool,
        fetch: @escaping @MainActor () async throws -> Value
    ) {
        self.slowAfter = slowAfter
        self.onRefused = onRefused
        self.fetch = fetch
    }

    func refresh() async {
        generation += 1
        let current = generation
        isLoading = true
        isSlow = false
        let slow = Task { [weak self, slowAfter] in
            try? await Task.sleep(for: slowAfter)
            guard !Task.isCancelled, let self, current == self.generation, self.isLoading else { return }
            self.isSlow = true
        }
        defer { slow.cancel() }
        do {
            let fresh = try await fetch()
            guard current == generation else { return }
            value = fresh
            readAt = Date()
            problem = nil
        } catch is CancellationError {
            guard current == generation else { return }
        } catch {
            guard current == generation else { return }
            let found = LoadProblem(error)
            problem = found
            if found == .refused { _ = await onRefused() }
            guard current == generation else { return }
        }
        isLoading = false
        isSlow = false
    }

    /// Puts a value the server just sent in answer to a change, without another read.
    func set(_ fresh: Value) {
        generation += 1
        value = fresh
        readAt = Date()
        problem = nil
        isLoading = false
        isSlow = false
    }
}

/// Shows what a `Loader` holds: the answer, the wait, or why there is none and a way to try again.
struct Loaded<Value, Content: View>: View {
    let loader: Loader<Value>
    /// Said in place of a problem while the Mac is expected to be away for a moment.
    var awayNote: String?
    @ViewBuilder let content: (Value) -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let value = loader.value {
                content(value)
            } else if loader.problem == nil {
                LoadingNote(isSlow: loader.isSlow)
            }
            if let awayNote, loader.value != nil, loader.problem != nil {
                Text(verbatim: awayNote).modifier(Aside())
            } else if let problem = loader.problem {
                ProblemNote(text: message(problem), action: ("Try again", { Task { await loader.refresh() } }))
            }
        }
    }

    private func message(_ problem: LoadProblem) -> String {
        guard loader.value != nil, let readAt = loader.readAt else { return problem.message }
        return "\(problem.message) This is from \(readAt.formatted(date: .omitted, time: .shortened))."
    }
}

/// The wait for an answer. After a few seconds it says what it waits for.
struct LoadingNote: View {
    let isSlow: Bool

    var body: some View {
        HStack(spacing: 10) {
            ProgressView()
            if isSlow { Text("Still waiting for your Mac").font(.subheadline).foregroundStyle(Palette.muted) }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isSlow ? "Still waiting for your Mac" : "Loading")
    }
}

extension View {
    /// Reads `loader` when the view appears and again each time something changed in the session.
    func reads<Value>(_ loader: Loader<Value>, in session: Session) -> some View {
        task(id: session.revision) { await loader.refresh() }
    }
}
