import Foundation
import Observation

/// The documents list and the search in it. A search waits for a short pause in typing, and the
/// rows on screen stay until its answer is in, so they never belong to other words than those they
/// were found with.
@MainActor
@Observable
final class DocumentsModel {
    typealias List = PagedList<DocumentSummary>

    static let debounce: Duration = .milliseconds(250)
    static let maximumLength = 256

    var query = "" {
        didSet { if query != oldValue { look(after: Self.debounce) } }
    }
    /// Only documents of this person, property or company. Nil: all of them.
    private(set) var entity: String?
    private(set) var list: List
    /// The search whose answer is still on its way.
    private(set) var searching: List?

    private let core: CoreClient
    private let onRefused: @MainActor () async -> Bool
    /// What the list on screen, or the one on its way, was asked for.
    private var asked = ""
    private var task: Task<Void, Never>?

    init(
        core: CoreClient, entity: String?, search: String = "", onRefused: @escaping @MainActor () async -> Bool
    ) {
        self.core = core
        self.entity = entity
        self.onRefused = onRefused
        let words = Self.normalised(search)
        list = Self.list(of: core, query: words, entity: entity, onRefused: onRefused)
        asked = words
        query = search
    }

    /// The same list, to be opened at full size.
    var shown: [String: String] {
        var params: [String: String] = [:]
        if let entity { params["entity"] = entity }
        if isSearch { params["q"] = Self.normalised(query) }
        return params
    }

    var isSearch: Bool { !Self.normalised(query).isEmpty }

    static func normalised(_ query: String) -> String {
        String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(maximumLength))
    }

    func showAll() {
        entity = nil
        asked = ""
        look(after: .zero, always: true)
    }

    private func look(after pause: Duration, always: Bool = false) {
        let words = Self.normalised(query)
        guard always || words != asked else { return }
        asked = words
        task?.cancel()
        let next = Self.list(of: core, query: words, entity: entity, onRefused: onRefused)
        searching = next
        task = Task {
            if pause > .zero { try? await Task.sleep(for: pause) }
            guard !Task.isCancelled else { return }
            await next.refresh()
            guard !Task.isCancelled else { return }
            list = next
            searching = nil
        }
    }

    private static func list(
        of core: CoreClient, query: String, entity: String?, onRefused: @escaping @MainActor () async -> Bool
    ) -> List {
        List(onRefused: onRefused) { offset, limit in
            try await core.documents(query: query, entity: entity, offset: offset, limit: limit)
        }
    }
}
