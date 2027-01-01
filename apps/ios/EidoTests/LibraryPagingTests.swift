import Foundation
import Testing

@testable import Eido

private struct LibraryItem: Identifiable, Equatable, Sendable { let id: Int }

/// Serves numbers in pages, as core serves rows, and keeps what was asked.
@MainActor
private final class LibraryPages {
    var rows = Array(1...7)
    var failure: (any Error)?
    private(set) var asked: [[Int]] = []

    func read(_ offset: Int, _ limit: Int) throws -> ListPage<LibraryItem> {
        asked.append([offset, limit])
        if let failure { throw failure }
        let page = rows.dropFirst(offset).prefix(limit).map { LibraryItem(id: $0) }
        return ListPage(items: page, nextOffset: offset + limit < rows.count ? offset + limit : nil)
    }
}

@MainActor
struct LibraryPagingTests {
    private let pages = LibraryPages()
    private let refused = Counter()

    private func list() -> PagedList<LibraryItem> {
        let pages = pages
        let refused = refused
        return PagedList(pageSize: 3, longestPage: 5, onRefused: { refused.increment(); return true }) { offset, limit in
            try pages.read(offset, limit)
        }
    }

    @Test("pages join in order until the last one")
    func joins() async {
        let list = list()
        await list.refresh()
        #expect(list.items.map(\.id) == [1, 2, 3])
        await list.loadMore()
        await list.loadMore()
        #expect(list.items.map(\.id) == [1, 2, 3, 4, 5, 6, 7])
        #expect(!list.hasMore)
        await list.loadMore()
        #expect(pages.asked == [[0, 3], [3, 3], [6, 3]])
    }

    @Test("a card in the chat shows five rows, and all of them are at full size")
    func cardRows() async {
        let list = list()
        await list.refresh()
        await list.loadMore()
        #expect(list.rows(at: .card).map(\.id) == [1, 2, 3, 4, 5])
        #expect(list.rows(at: .full).map(\.id) == [1, 2, 3, 4, 5, 6])
    }

    @Test("a row that moved onto the next page is not shown twice")
    func noDoubles() async {
        let list = list()
        await list.refresh()
        pages.rows.insert(0, at: 0)
        await list.loadMore()
        #expect(list.items.map(\.id) == [1, 2, 3, 4, 5])
    }

    @Test("reading again reads as many rows as are shown, up to the longest page")
    func refreshKeepsLength() async {
        let list = list()
        await list.refresh()
        await list.loadMore()
        await list.refresh()
        #expect(pages.asked.last == [0, 5])
        #expect(list.items.map(\.id) == [1, 2, 3, 4, 5])
        #expect(list.hasMore)
    }

    @Test("a page that does not come leaves the rows and can be asked for again")
    func failedPage() async {
        let list = list()
        await list.refresh()
        pages.failure = APIError.unreachable
        await list.loadMore()
        #expect(list.moreProblem == .offline)
        #expect(list.items.map(\.id) == [1, 2, 3])
        pages.failure = nil
        await list.loadMore()
        #expect(list.moreProblem == nil)
        #expect(list.items.count == 6)
    }

    @Test("a page turned away asks the app to check the session")
    func refusedPage() async {
        let list = list()
        await list.refresh()
        pages.failure = APIError.http(status: 401, code: nil)
        await list.loadMore()
        #expect(refused.value == 1)
    }
}

@MainActor
struct LibraryDocumentsTests {
    private func documents(
        entity: String? = nil, search: String = "", _ handler: @escaping FakeTransport.Handler
    ) throws -> (DocumentsModel, FakeTransport) {
        let transport = FakeTransport(handler)
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let core = CoreClient(api: APIClient(origin: origin, transport: transport))
        return (DocumentsModel(core: core, entity: entity, search: search, onRefused: { false }), transport)
    }

    /// One document, named after the words it was searched with.
    private nonisolated static func answer(_ request: URLRequest) -> (status: Int, body: Data) {
        let parts = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        let words = parts?.queryItems?.first { $0.name == "q" }?.value ?? "everything"
        return (200, Data(#"""
        {"documents":[{"sha256":"\#(words)","name":"\#(words)","source":"gmail","sourceRef":"r","mime":"message/rfc822",
        "type":null,"typeSource":null,"entity":{"id":"e1","kind":"personal","name":"Sam","tag":"p"},
        "ingestedAt":"2026-12-01T09:00:00Z","occurredAt":null,"keyFacts":[]}],"nextOffset":null}
        """#.utf8))
    }

    @Test("typing on within the pause searches once, for the last words")
    func debounce() async throws {
        let (model, transport) = try documents(Self.answer)
        model.query = "bo"
        model.query = "boat"
        model.query = "boat & sail "
        #expect(await waitUntil { model.searching == nil })
        #expect(model.list.items.map(\.id) == ["boat & sail"])
        #expect(transport.requests.count == 1)
    }

    @Test("the rows on screen stay until the search has its answer")
    func keepsRows() async throws {
        let (model, _) = try documents(Self.answer)
        await model.list.refresh()
        model.query = "boat"
        #expect(model.searching != nil)
        #expect(model.list.items.map(\.id) == ["everything"])
        #expect(await waitUntil { model.list.items.map(\.id) == ["boat"] })
    }

    @Test("a search that fails shows no rows of the search before it")
    func failedSearch() async throws {
        let (model, _) = try documents { request in
            if request.url?.query?.contains("q=") == true { throw URLError(.notConnectedToInternet) }
            return Self.answer(request)
        }
        await model.list.refresh()
        model.query = "boat"
        #expect(await waitUntil { model.searching == nil })
        #expect(model.list.items.isEmpty)
        #expect(model.list.loader.problem == .offline)
    }

    @Test("the whole list opens on the search and the person of the card it came from")
    func fullSize() async throws {
        let (model, transport) = try documents(entity: "e1", search: "boat", Self.answer)
        #expect(model.shown == ["entity": "e1", "q": "boat"])
        #expect(model.searching == nil, "it was made with the words, so nothing is searched twice")
        await model.list.refresh()
        #expect(transport.requests.map { $0.url?.query } == ["limit=50&offset=0&q=boat&entity=e1"])
    }

    @Test("showing all documents drops the person or company, and keeps the words")
    func showAll() async throws {
        let (model, transport) = try documents(entity: "e 1", Self.answer)
        model.query = "boat"
        #expect(await waitUntil { model.searching == nil })
        #expect(transport.requests.last?.url?.query == "limit=50&offset=0&q=boat&entity=e%201")
        model.showAll()
        #expect(await waitUntil { model.searching == nil })
        #expect(transport.requests.last?.url?.query == "limit=50&offset=0&q=boat")
    }
}
