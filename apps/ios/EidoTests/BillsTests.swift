import Foundation
import Testing

@testable import Eido

/// Core's obligations: a list that changes as items are done and opened again.
final class FakeBills: @unchecked Sendable {
    private let lock = NSLock()
    private var status: [Int: String]
    private let extra: [Int: String]
    private var _posts: [String] = []
    private var _failure: (code: String?, happens: Bool, status: Int)?

    /// `extra` replaces the fields after `status` of one row.
    init(_ status: [Int: String], extra: [Int: String] = [:]) {
        self.status = status
        self.extra = extra
    }

    var posts: [String] { lock.withLock { _posts } }
    func set(_ id: Int, _ status: String) { lock.withLock { self.status[id] = status } }
    /// The next change is refused with `code`, or gets no answer when it is nil. `happens` says
    /// whether core made it all the same.
    func failNext(_ code: String?, happens: Bool = false, status: Int = 409) {
        lock.withLock { _failure = (code, happens, status) }
    }

    private func row(_ id: Int, _ status: String) -> String {
        let rest = extra[id] ?? #""party":"Harbor Marina","dueAt":"2026-10-\#(10 + id)","direction":null"#
        return #"{"id":\#(id),"action":"Bill \#(id)","status":"\#(status)",\#(rest),"entity":{"id":"e","name":"Me","tag":"me"},"source":{"documentId":"d\#(id)","span":{"start":0,"end":1}}}"#
    }

    lazy var transport = FakeTransport { [self] request in try lock.withLock { try handle(request) } }

    private func handle(_ request: URLRequest) throws -> (status: Int, body: Data) {
        let parts = (request.url?.path ?? "").split(separator: "/").map(String.init)
        let query = request.url?.query ?? ""
        if request.httpMethod == "GET" {
            let rows = status.sorted { $0.key < $1.key }.filter { id, status in
                query.hasPrefix("id=") ? query == "id=\(id)" : status == "open"
            }
            return ok(#"{"obligations":[\#(rows.map { row($0.key, $0.value) }.joined(separator: ","))],"nextOffset":null}"#)
        }
        guard parts.count == 5, let id = Int(parts[3]) else { return (404, Data()) }
        _posts.append("\(parts[4]) \(id) \(String(decoding: request.httpBody ?? Data(), as: UTF8.self))")
        let failure = _failure
        _failure = nil
        let result = parts[4] == "reopen" ? "open" : "done"
        if failure == nil || failure?.happens == true { status[id] = result }
        if let failure {
            guard let code = failure.code else { throw URLError(.networkConnectionLost) }
            return (failure.status, Data(#"{"error":{"code":"\#(code)","message":"No."}}"#.utf8))
        }
        return ok(#"{"id":\#(id),"status":"\#(result)"}"#)
    }

    private func ok(_ body: String) -> (status: Int, body: Data) { (200, Data(body.utf8)) }

    func core() throws -> CoreClient {
        CoreClient(api: APIClient(
            origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), transport: transport))
    }
}

@MainActor
struct BillsModelTests {
    private func model(_ server: FakeBills, obligation: String? = nil, changed: Counter = Counter()) throws -> BillsModel {
        BillsModel(
            core: try server.core(), obligation: obligation, changed: { changed.increment() }, refused: { false })
    }

    private func item(_ model: BillsModel, _ id: Int) throws -> DueItem {
        try #require(model.rows.first { $0.id == id })
    }

    @Test("late ones come first and undated ones last, and a reply is not a bill")
    func order() async throws {
        let server = FakeBills([1: "open", 2: "open", 3: "open", 4: "open"], extra: [
            1: #""party":null,"dueAt":null,"direction":null"#,
            2: #""party":null,"dueAt":"2026-12-01","direction":null"#,
            3: #""party":null,"dueAt":"2026-10-01","direction":null"#,
            4: #""party":"Ada","dueAt":"2026-10-02","direction":"owed""#,
        ])
        let model = try model(server)
        await model.list.refresh()
        #expect(model.rows.map(\.id) == [3, 2, 1])
    }

    @Test("a bill marked done stays to be undone, and undoing it opens it again")
    func doneAndUndo() async throws {
        let server = FakeBills([1: "open", 2: "open"])
        let changed = Counter()
        let model = try model(server, changed: changed)
        await model.list.refresh()
        let first = try item(model, 1)
        await model.settle(first)
        #expect(server.posts == ["done 1 {}"])
        #expect(changed.value == 1)
        await model.list.refresh()
        #expect(model.rows.map(\.id) == [1, 2])
        #expect(model.mark(first) == .done(problem: nil))
        await model.undo(first)
        #expect(server.posts.last == "reopen 1 {}")
        #expect(model.mark(first) == nil)
        #expect(model.rows.map(\.id) == [1, 2])
        await model.list.refresh()
        #expect(model.rows.map(\.id) == [1, 2])
        let again = try item(model, 1)
        #expect(model.mark(again) == nil)
    }

    @Test("a bill opened again somewhere else is open here after the next read")
    func reopenedElsewhere() async throws {
        let server = FakeBills([1: "open"])
        let model = try model(server)
        await model.list.refresh()
        let bill = try item(model, 1)
        await model.settle(bill)
        await model.list.refresh()
        server.set(1, "open")
        await model.list.refresh()
        #expect(model.mark(bill) == nil)
    }

    @Test("no answer is said to be unknown, is not sent twice, and the list is read again")
    func noAnswer() async throws {
        let server = FakeBills([1: "open"])
        let changed = Counter()
        let model = try model(server, changed: changed)
        await model.list.refresh()
        let bill = try item(model, 1)
        server.failNext(nil)
        await model.settle(bill)
        #expect(model.mark(bill) == .failed(.noAnswer))
        #expect(server.posts.count == 1)
        #expect(changed.value == 1)
    }

    @Test("a server error is no answer: the change may have been made", arguments: [
        (503, "busy"), (503, "gate_unavailable"), (502, "unconfirmed"), (500, "internal"),
    ])
    func serverError(status: Int, code: String) async throws {
        let changed = Counter()
        let server = FakeBills([1: "open"])
        let model = try model(server, changed: changed)
        await model.list.refresh()
        let bill = try item(model, 1)
        server.failNext(code, status: status)
        await model.settle(bill)
        #expect(model.mark(bill) == .failed(.noAnswer))
        #expect(changed.value == 1)
    }

    @Test("a change that got no answer but was made shows as made once it is read again")
    func noAnswerButMade() async throws {
        let server = FakeBills([1: "open"])
        let model = try model(server, obligation: "1")
        let chosen = try #require(model.chosen)
        await chosen.refresh()
        let bill = try #require(model.chosenItem)
        server.failNext(nil, happens: true)
        await model.settle(bill)
        #expect(model.mark(bill) == .failed(.noAnswer))
        await chosen.refresh()
        let again = try #require(model.chosenItem)
        #expect(model.mark(again) == .done(problem: nil))
    }

    @Test("a refusal says why and leaves the bill open", arguments: [
        ("invalid_transition", DueChangeProblem.changedElsewhere), ("not_found", .gone), ("busy", .refused),
    ])
    func refused(code: String, problem: DueChangeProblem) async throws {
        let server = FakeBills([1: "open"])
        let model = try model(server)
        await model.list.refresh()
        let bill = try item(model, 1)
        server.failNext(code)
        await model.settle(bill)
        #expect(model.mark(bill) == .failed(problem))
    }

    @Test("an undo that failed keeps the bill done and says so")
    func undoFailed() async throws {
        let server = FakeBills([1: "open"])
        let model = try model(server)
        await model.list.refresh()
        let bill = try item(model, 1)
        await model.settle(bill)
        await model.list.refresh()
        server.failNext("busy")
        await model.undo(bill)
        #expect(model.mark(bill) == .done(problem: .refused))
        #expect(model.rows.map(\.id) == [1])
    }

    @Test("the amount a document asks for is shown, and makes it something to pay")
    func amount() async throws {
        let server = FakeBills([1: "open", 2: "open"], extra: [
            1: #""party":"Harbor Marina","dueAt":"2026-10-28","direction":null,"amount":{"amountCents":41280,"currency":"USD"}"#,
        ])
        let model = try model(server)
        await model.list.refresh()
        let bill = try item(model, 1)
        let date = try item(model, 2)
        #expect(DayWords.amount(bill, locale: Locale(identifier: "en_US")) == "$412.80")
        #expect(bill.isPayment)
        #expect(DayWords.amount(date) == nil)
        #expect(!date.isPayment)
    }

    @Test("\"not paid\" takes the hint away and changes nothing on the Mac")
    func notPaid() async throws {
        let server = FakeBills([1: "open"], extra: [
            1: #""party":"Riverside","dueAt":"2026-10-28","direction":null,"looksPaid":{"amountCents":18600,"currency":"USD","payee":"RIVERSIDE ELEC","paidOn":"2026-10-28"}"#,
        ])
        let model = try model(server)
        await model.list.refresh()
        let bill = try item(model, 1)
        let hint = try #require(model.hint(bill))
        let today = try #require(DueDay("2026-10-30"))
        #expect(DayWords.looksPaid(hint, today: today, locale: Locale(identifier: "en_US"))
            == "Looks paid: $186.00 to RIVERSIDE ELEC on Oct 28")
        model.sayNotPaid(bill)
        #expect(model.hint(bill) == nil)
        #expect(server.posts.isEmpty)
        model.undoNotPaid(bill)
        #expect(model.hint(bill) == hint)
    }

    @Test("the one asked for is shown once, whatever its status, and can be opened again")
    func chosen() async throws {
        let server = FakeBills([1: "open", 2: "done"])
        let model = try model(server, obligation: "2")
        let chosen = try #require(model.chosen)
        await model.list.refresh()
        await chosen.refresh()
        let bill = try #require(model.chosenItem)
        #expect(model.rows.map(\.id) == [1])
        #expect(model.mark(bill) == .done(problem: nil))
        await model.undo(bill)
        #expect(model.mark(bill) == nil)
        await chosen.refresh()
        await model.list.refresh()
        let again = try #require(model.chosenItem)
        #expect(model.mark(again) == nil)
        #expect(model.rows.map(\.id) == [1])
    }

    @Test("one that does not exist is said to be missing", arguments: ["9", "abc", "0"])
    func missing(id: String) async throws {
        let model = try model(FakeBills([1: "open"]), obligation: id)
        let chosen = try #require(model.chosen)
        #expect(!model.isChosenMissing)
        await chosen.refresh()
        #expect(model.isChosenMissing)
    }

    @Test("an answer about another bill or another state is not taken for a success")
    func wrongAnswer() async throws {
        let server = FakeDayServer()
        let core = CoreClient(api: try server.api())
        server.answer("/api/core/obligations/1/done", #"{"id":2,"status":"done"}"#)
        await #expect(throws: APIError.invalidResponse) { try await core.changeDueItem(1, .done) }
        server.answer("/api/core/obligations/1/done", #"{"id":1,"status":"open"}"#)
        await #expect(throws: APIError.invalidResponse) { try await core.changeDueItem(1, .done) }
    }

    @Test("every page is read, and a row that moved between two comes once")
    func pages() async throws {
        let server = FakeDayServer()
        func row(_ id: Int) -> String {
            #"{"id":\#(id),"action":"A","party":null,"dueAt":null,"direction":null,"status":"open","entity":{"id":"e","name":"Me","tag":"me"},"source":{"documentId":"d","span":{"start":0,"end":1}}}"#
        }
        server.answer("/api/core/obligations?status=open&limit=200&offset=0", #"{"obligations":[\#(row(1)),\#(row(2))],"nextOffset":200}"#)
        server.answer("/api/core/obligations?status=open&limit=200&offset=200", #"{"obligations":[\#(row(2)),\#(row(3))],"nextOffset":null}"#)
        let all = try await CoreClient(api: try server.api()).openDueItems()
        #expect(all.items.map(\.id) == [1, 2, 3])
        #expect(!all.isCut)
    }
}

struct DueSpanTests {
    private func day(_ text: String) throws -> DueDay { try #require(DueDay(text)) }

    @Test("the line runs from the earliest late one to the last, with today where it falls")
    func positions() throws {
        let line = try #require(DueSpan.line([
            (day: try day("2026-10-16"), isSettled: false), (day: try day("2026-10-26"), isSettled: false),
            (day: try day("2026-10-21"), isSettled: true),
        ], today: try day("2026-10-18")))
        #expect(line.marks.map(\.position) == [0, 0.5, 1])
        #expect(line.marks.map(\.isSettled) == [false, true, false])
        #expect(line.today == 0.2)
    }

    @Test("two things on one day are one mark, settled only when both are")
    func sameDay() throws {
        let today = try day("2026-10-18")
        let line = try #require(DueSpan.line([(day: today, isSettled: true), (day: today, isSettled: false)], today: today))
        #expect(line.marks == [DueSpan.Mark(day: today, position: 0, isSettled: false)])
        #expect(line.last == today)
    }

    @Test("a day far off is left to the list, and with nothing near there is no line")
    func far() throws {
        let today = try day("2026-10-18")
        let far = try day("2027-10-18")
        let near = try day("2026-10-19")
        #expect(DueSpan.line([(day: far, isSettled: false)], today: today) == nil)
        #expect(DueSpan.line([(day: far, isSettled: false), (day: near, isSettled: false)], today: today)?.last == near)
    }
}
