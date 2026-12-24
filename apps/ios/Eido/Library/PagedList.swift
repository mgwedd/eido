import Foundation
import Observation

/// A list read a page at a time. The first page is an ordinary `Loader`, so it waits, fails and
/// goes stale like everything else; the pages after it belong to that read and leave with it.
@MainActor
@Observable
final class PagedList<Item: Identifiable & Sendable> where Item.ID: Sendable {
    typealias Fetch = @MainActor (_ offset: Int, _ limit: Int) async throws -> ListPage<Item>

    private struct Rest {
        /// The read of the first page these belong to.
        let after: Date
        var items: [Item]
        var nextOffset: Int?
    }

    private(set) var isLoadingMore = false
    private(set) var moreProblem: LoadProblem?
    private var rest: Rest?

    private let pageSize: Int
    private let longestPage: Int
    private let onRefused: @MainActor () async -> Bool
    private let fetch: Fetch

    /// Reads as many rows again as are on screen, so a refresh never shortens the list under the
    /// owner's finger.
    @ObservationIgnored private(set) lazy var loader: Loader<ListPage<Item>> = Loader(
        onRefused: self.onRefused,
        fetch: { [weak self] in
            guard let self else { throw CancellationError() }
            let wanted = min(self.longestPage, max(self.pageSize, self.items.count))
            return try await self.fetch(0, wanted)
        })

    init(
        pageSize: Int = 50, longestPage: Int = 200, onRefused: @escaping @MainActor () async -> Bool,
        fetch: @escaping Fetch
    ) {
        self.pageSize = pageSize
        self.longestPage = longestPage
        self.onRefused = onRefused
        self.fetch = fetch
    }

    /// The later pages, while the first page they were read after is still the one shown.
    private var current: Rest? {
        guard let rest, rest.after == loader.readAt else { return nil }
        return rest
    }

    var items: [Item] { (loader.value?.items ?? []) + (current?.items ?? []) }

    private var nextOffset: Int? {
        if let current { return current.nextOffset }
        return loader.value?.nextOffset
    }

    var hasMore: Bool { nextOffset != nil }

    func refresh() async {
        moreProblem = nil
        await loader.refresh()
    }

    /// Adds the next page. One at a time; a page that arrives after the list was read again is
    /// dropped, and a row that moved onto it from the page before is not shown twice.
    func loadMore() async {
        guard !isLoadingMore, let readAt = loader.readAt, let offset = nextOffset else { return }
        isLoadingMore = true
        moreProblem = nil
        defer { isLoadingMore = false }
        do {
            let page = try await fetch(offset, pageSize)
            guard readAt == loader.readAt else { return }
            let known = Set(items.map(\.id))
            let fresh = page.items.filter { !known.contains($0.id) }
            rest = Rest(after: readAt, items: (current?.items ?? []) + fresh, nextOffset: page.nextOffset)
        } catch is CancellationError {
            return
        } catch {
            let found = LoadProblem(error)
            moreProblem = found
            if found == .refused { _ = await onRefused() }
        }
    }
}
