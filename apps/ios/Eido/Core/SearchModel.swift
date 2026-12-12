import Foundation
import Observation

/// Search over past Ask conversations (`GET /api/core/conversations/search`). The query waits
/// for a short pause in typing and for at least two characters, as the web app does.
@MainActor
@Observable
final class SearchModel {
    static let minimumLength = 2
    static let maximumLength = 256
    static let limit = 20
    static let debounce: Duration = .milliseconds(250)

    enum State: Equatable {
        case idle
        case loading
        case results([ConversationSearchResponse.Hit])
        case empty
        case failed(offline: Bool)
    }

    private(set) var state: State = .idle
    var query = "" {
        didSet { if query != oldValue { queryChanged() } }
    }

    private let core: CoreClient
    private let onRefused: () async -> Bool
    private var task: Task<Void, Never>?

    init(core: CoreClient, onRefused: @escaping () async -> Bool) {
        self.core = core
        self.onRefused = onRefused
    }

    /// The query as sent: trimmed and cut to the length core accepts.
    static func normalised(_ query: String) -> String {
        String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maximumLength))
    }

    func retry() { queryChanged(immediately: true) }

    private func queryChanged(immediately: Bool = false) {
        task?.cancel()
        let text = Self.normalised(query)
        guard text.count >= Self.minimumLength else {
            state = .idle
            return
        }
        state = .loading
        task = Task { [core] in
            if !immediately {
                try? await Task.sleep(for: Self.debounce)
            }
            guard !Task.isCancelled else { return }
            let next: State
            do {
                let hits = try await core.search(text, limit: Self.limit)
                next = hits.isEmpty ? .empty : .results(hits)
            } catch is CancellationError {
                return
            } catch APIError.unreachable {
                next = .failed(offline: true)
            } catch APIError.http(let status, _) where status == 401 || status == 403 {
                _ = await onRefused()
                next = .failed(offline: false)
            } catch {
                next = .failed(offline: false)
            }
            guard !Task.isCancelled else { return }
            state = next
        }
    }
}
