import Foundation
import Testing

@testable import Eido

/// Answers one call after another: the last answer for a path stays. Nil is a call that gets no answer.
private final class ActivityRunGate: @unchecked Sendable {
    private let lock = NSLock()
    private var answers: [String: [(Int, String)?]] = [:]

    /// `path` without `/api/gate/`.
    func set(_ path: String, _ each: (Int, String)?...) { lock.withLock { answers["/api/gate/" + path] = each } }

    lazy var transport = FakeTransport { [self] request in
        let path = request.url?.path ?? ""
        let answer = lock.withLock { () -> (Int, String)? in
            guard var left = answers[path], let next = left.first else { return nil }
            if left.count > 1 {
                left.removeFirst()
                answers[path] = left
            }
            return next
        }
        guard let (status, body) = answer else { throw URLError(.timedOut) }
        return (status, Data(body.utf8))
    }

    func client() throws -> GateClient {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        return GateClient(api: APIClient(origin: origin, transport: transport))
    }

    /// The bodies sent to a path, in order.
    func bodies(_ path: String) throws -> [JSONValue] {
        try transport.requests.filter { $0.httpMethod == "POST" && $0.url?.path == "/api/gate/" + path }
            .map { try JSONDecoder().decode(JSONValue.self, from: $0.httpBody ?? Data()) }
    }
}

private let runJSON = #"""
    {"id":"m1","party":"claude","from":"2026-05-10T09:04:00.000Z","to":"2026-05-10T09:12:00.000Z","changes":12,
     "kinds":[{"kind":"things.complete_todo","count":4},{"kind":"things.add_todo","count":8}],
     "undoIds":["m9","m8","m7"],"undone":3,
     "cannotUndo":[{"kind":"things.complete_todo","count":4,"titles":["Buy soil","Water the plot"]},
                   {"kind":"things.add_todo","count":2}]}
    """#

private func activityRun() throws -> ActivityRun {
    try JSONDecoder().decode(ActivityRun.self, from: Data(runJSON.utf8))
}

struct ActivityRunWordsTests {
    @Test("a run says who, how many of what, and what stays by name where eido knows it")
    func words() throws {
        let run = try activityRun()
        #expect(ActivityRunWords.title(run) == "Claude made 12 changes")
        #expect(ActivityRunWords.kinds(run) == "Add a to-do 8, Complete a to-do 4")
        #expect(ActivityRunWords.kept(run) == "Buy soil, Water the plot and 2 more, Add a to-do 2")
        #expect(ActivityRunPart.of(run).map { $0.words(run) } == [
            "3 can be undone", "3 undone",
            "6 can't be undone: Buy soil, Water the plot and 2 more, Add a to-do 2",
        ])
    }

    @Test("a run may go on until its pause is longer than any inside one")
    func goesOn() throws {
        let run = try activityRun()
        let within = try #require(ISODate.parse("2026-05-10T09:16:59.000Z"))
        let after = try #require(ISODate.parse("2026-05-10T09:17:00.000Z"))
        #expect(run.mayGoOn(now: within))
        #expect(!run.mayGoOn(now: after))
    }

    @Test("the rows of a run that took less than an hour leave the time to the line above them")
    func rowTimes() throws {
        #expect(!ActivityRunWords.timesRows(try activityRun()))
        let long = runJSON.replacingOccurrences(of: "T09:12:00", with: "T10:04:00")
        #expect(ActivityRunWords.timesRows(try JSONDecoder().decode(ActivityRun.self, from: Data(long.utf8))))
    }

    @Test("one change among many still shows in the bar, and the parts fill it exactly")
    func bar() {
        let widths = ActivityRunPart.widths([199, 1], in: 303, gap: 3, least: 14)
        #expect(widths.map { $0.rounded() } == [285, 15])
        #expect(abs(widths.reduce(3, +) - 303) < 0.001)
        #expect(ActivityRunPart.widths([], in: 300, gap: 3, least: 14).isEmpty)
    }

    @Test("Stop is there only for a run that changed to-dos without asking")
    func stoppable() throws {
        let run = try activityRun()
        #expect(run.changedTodosUnasked([activityRow(1, "execute", "m1")]))
        #expect(!run.changedTodosUnasked([activityRow(1, "execute", "m1", by: "you")]))
        #expect(!run.changedTodosUnasked([activityRow(1, "execute.failed.item_changed", "m1")]))
        let archived = ActivityRun(
            id: "m1", party: "eido", from: run.from, to: run.to, changes: 2,
            kinds: [ActivityRun.Kind(kind: "email.archive", count: 2)], undoIds: [], undone: 0, cannotUndo: [])
        #expect(!archived.changedTodosUnasked([activityRow(1, "execute", "m1")]))
    }

    @Test("a run is one line among the days, where its last change is, and what the owner approved stays apart")
    func folds() throws {
        let run = try activityRun()
        func row(_ seq: Int, _ target: String, by actor: String = "auto", names: Bool = true) -> ActivityEntry {
            var row = activityRow(seq, "execute", target, by: actor)
            if names { row.run = "m1" }
            return row
        }
        // The oldest was read before its run had a second change, so it does not name it.
        let rows = [row(9, "m9"), row(8, "alone", names: false), row(7, "m7", by: "you"), row(6, "m2"), row(5, "m1", names: false)]
        let now = try #require(ISODate.parse("2026-05-10T15:00:00.000Z"))
        let day = try #require(ActivityDays.days(rows, runs: [run], now: now).first)
        #expect(day.deeds.map(\.id) == [9, 8, 7])
        #expect(day.deeds.map { $0.run?.id } == ["m1", nil, nil])
        #expect(day.count(.alone) == 13)
    }

    private func undone(_ id: String, _ outcome: String, _ left: [ActivityLeft]? = nil) -> ActivityUndone {
        ActivityUndone(id: id, outcome: outcome, notPutBack: left)
    }

    private let notes = [
        ActivityLeft(field: "notes", before: "Tape, markers"), ActivityLeft(field: "place", before: nil),
        ActivityLeft(field: "tags", before: ""),
    ]

    @Test("one undo says what came of it, and never calls one that may have run failed", arguments: [
        ("undone", "Undone.", false), ("already_undone", "Undone.", false),
        ("cannot", "This can't be undone any more.", true),
        ("unavailable", "Not undone. eido couldn't get to it just now. Try again.", true),
        ("unknown", "It is not known whether this was undone. Check the app it changed.", true),
        ("a_new_ending", "It is not known whether this was undone. Check the app it changed.", true),
        ("running", "Still being undone. Look again in a minute.", false),
    ])
    func one(outcome: String, text: String, isProblem: Bool) {
        #expect(ActivityRunWords.one(undone("a", outcome)) == ActivityNote(text: text, isProblem: isProblem))
    }

    @Test("what an undo left is named part by part, with what stood there where there was something")
    func left() throws {
        let partly = ActivityRunWords.one(undone("a", "undone", notes))
        #expect(partly.text == "Undone, but not all of it.")
        let over = try #require(partly.left.first)
        #expect(over.text == "Not put back: notes, list or day, tags.")
        #expect(over.texts.map(\.before) == ["Tape, markers"])
        let changed = ActivityRunWords.one(undone("a", "cannot", notes))
        #expect(changed.text == "It was changed again since, so eido left it as it is.")
        #expect(changed.isProblem)
        #expect(changed.left == partly.left)
    }

    @Test("many undos are one sentence for each way they went, and name what was left of which")
    func many() {
        let note = ActivityRunWords.many([
            undone("a", "undone"), undone("b", "undone", notes), undone("c", "unavailable"), undone("d", "cannot"),
            undone("e", "unknown"), undone("f", "running"),
        ], names: ["b": "Pack the box"])
        #expect(note.text == "2 undone. 1 still being undone. 1 not undone. Try again. 1 can no longer be undone. "
            + "1 may or may not be undone. Check in the app.")
        #expect(note.isProblem)
        #expect(note.left.map(\.name) == ["Pack the box"])
        #expect(note.spoken.hasSuffix("Pack the box: Not put back: notes, list or day, tags."))
        #expect(!ActivityRunWords.many([undone("a", "undone")], names: [:]).isProblem)
    }
}

@MainActor
struct ActivityRunUndoTests {
    @Test("a long undo is asked about again, only for what is still under way")
    func asksAgain() async throws {
        let gate = ActivityRunGate()
        gate.set("executions/undo",
                 (200, #"{"items":[{"id":"m9","outcome":"undone"},{"id":"m8","outcome":"running"},{"id":"m7","outcome":"running"}]}"#),
                 (200, #"{"items":[{"id":"m8","outcome":"undone"},{"id":"m7","outcome":"running"}]}"#),
                 (200, #"{"items":[{"id":"m7","outcome":"cannot","notPutBack":[{"field":"title","before":"Old"}]}]}"#))
        let reads = Counter()
        let changes = ActivityChanges(
            gate: try gate.client(), askAgain: .zero, changed: { reads.increment() }, refused: { false })
        let run = try activityRun()
        await changes.undoAll(run) { $0 == "m7" ? "Buy soil" : nil }
        let asked = try gate.bodies("executions/undo").map { $0["ids"]?.strings }
        #expect(asked == [["m9", "m8", "m7"], ["m8", "m7"], ["m7"]])
        let note = try #require(changes.notes[ActivityChanges.key(run)])
        #expect(note.text == "2 undone. 1 can no longer be undone.")
        #expect(note.left.map(\.name) == ["Buy soil"])
        #expect(changes.undone.isEmpty && changes.running.isEmpty)
        #expect(reads.value == 1)
    }

    @Test("an undo of many that got no answer says that some may be undone, and is not sent again")
    func noAnswer() async throws {
        let gate = ActivityRunGate()
        let changes = ActivityChanges(gate: try gate.client(), askAgain: .zero, changed: {}, refused: { false })
        let run = try activityRun()
        await changes.undoAll(run) { _ in nil }
        #expect(changes.notes[ActivityChanges.key(run)] == ActivityNote(text: "No answer. Some may be undone.", isProblem: true))
        #expect(gate.transport.requests.count == 1)
    }

    @Test("every page of a run is read, and an id of nothing is an empty one")
    func reads() async throws {
        func page(_ seqs: ClosedRange<Int>, _ rest: String) -> String {
            let rows = seqs.reversed().map { seq in
                #"{"seq":\#(seq),"ts":"2026-05-10T09:00:00.000Z","displayActor":"auto","action":"execute","target":"m\#(seq)","detailHash":"a","undo":"none","run":"m1"}"#
            }
            return #"{"entries":[\#(rows.joined(separator: ","))]\#(rest)}"#
        }
        let gate = ActivityRunGate()
        gate.set("audit", (200, page(11...60, #","nextBefore":11,"runs":[\#(runJSON)]"#)), (200, page(1...10, "")))
        let read = try await gate.client().activityRun("m1")
        #expect(read.entries.map(\.seq) == Array((1...60).reversed()))
        #expect(read.run?.id == "m1")
        #expect(gate.transport.requests.compactMap { $0.url?.query } == ["limit=50&run=m1", "limit=50&run=m1&before=11"])
        gate.set("audit", (200, #"{"entries":[]}"#))
        #expect(try await gate.client().activityRun("gone") == ActivityRunRead(run: nil, entries: []))
    }
}

@MainActor
struct ActivityStopTests {
    private static let first = String(repeating: "a", count: 64)
    private static let newer = String(repeating: "b", count: 64)

    private static func view(_ lines: String, more: String = "", hash: String? = nil) -> String {
        #"{"verified":true,"chosen":true,"hash":"\#(hash ?? first)","suggestions":[],"review":false\#(more),"rules":{"edition":1,"dial":3,"groups":[],"lines":[\#(lines)]}}"#
    }

    private static func parsed(_ text: String) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
    }

    private static let open =
        #"{"party":"claude","thing":"area:todos","see":100,"hide":["numbers"],"act":2},{"party":"claude","thing":"item:todos:t-1","act":2},{"party":"claude","thing":"area:email","see":25,"hide":[],"act":1},{"party":"eido","thing":"area:todos","act":2}"#
    private static let closed =
        #"{"party":"claude","thing":"area:todos","see":100,"hide":["numbers"],"act":0},{"party":"claude","thing":"item:todos:t-1","act":0},{"party":"claude","thing":"area:email","see":25,"hide":[],"act":1},{"party":"eido","thing":"area:todos","act":2}"#

    @Test("only its changes to to-dos end: what it reads, other parts and other parties stay as they were")
    func closes() throws {
        let open = try Self.parsed(Self.view(Self.open)), closed = try Self.parsed(Self.view(Self.closed))
        let closing = try #require(try AccessRules.stoppingTodos(open, party: "claude"))
        #expect(closing.replaces == Self.first)
        #expect(closing.rules == closed["rules"])
        #expect(try AccessRules.stoppingTodos(closed, party: "claude") == nil)
    }

    @Test("a party with no rule of its own gets one, and to-do changes from an earlier setting end with it")
    func carried() throws {
        let view = try Self.parsed(Self.view("", more: #","carried":[{"kind":"things.add_todo","act":2}]"#))
        let claude = try #require(try AccessRules.stoppingTodos(view, party: "claude"))
        let own: JSONValue = ["party": "claude", "thing": "area:todos", "act": 0]
        #expect(claude.rules["lines"]?.items == [own])
        #expect(claude.rules["linesOnly"]?.bool == true)
        let eido = try #require(try AccessRules.stoppingTodos(view, party: "eido"))
        #expect(eido.rules["linesOnly"] == nil)
    }

    @Test("rules that can't be read are not taken for closed ones")
    func unread() {
        #expect(throws: APIError.invalidResponse) { try AccessRules.stoppingTodos(["verified": true], party: "claude") }
    }

    private func made(_ gate: ActivityRunGate) throws -> ActivityStop {
        ActivityStop(party: "claude", gate: try gate.client(), changed: {}, refused: { false })
    }

    @Test("rules that changed on the way are read and closed once more")
    func stale() async throws {
        let gate = ActivityRunGate()
        gate.set("access", (200, Self.view(Self.open)), (200, Self.view(Self.open, hash: Self.newer)))
        gate.set("access/close", (409, #"{"code":"stale","message":"No."}"#), (200, Self.view(Self.closed)))
        let stop = try made(gate)
        await stop.stop()
        #expect(stop.state == .stopped)
        #expect(try gate.bodies("access/close").map { $0["replaces"]?.string } == [Self.first, Self.newer])
    }

    @Test("when no answer came, the rules in force say whether it stopped", arguments: [true, false])
    func unclear(isClosed: Bool) async throws {
        let gate = ActivityRunGate()
        gate.set("access", (200, Self.view(Self.open)), (200, Self.view(isClosed ? Self.closed : Self.open)))
        let stop = try made(gate)
        await stop.stop()
        #expect(stop.state == (isClosed ? .stopped : .open))
        #expect(stop.problem == (isClosed ? nil : "Can't reach your Mac. Claude was not stopped."))
        #expect(try gate.bodies("access/close").count == 1)
    }

    @Test("when nothing can be read after it, it does not claim either")
    func unknown() async throws {
        let gate = ActivityRunGate()
        gate.set("access", (200, Self.view(Self.open)), nil)
        let stop = try made(gate)
        await stop.stop()
        #expect(stop.state == .open)
        #expect(stop.problem == "No answer came back, so it is not known whether Claude was stopped. Try again.")
    }

    @Test("a party that was stopped before is shown so at once, and nothing is sent")
    func stoppedBefore() async throws {
        let gate = ActivityRunGate()
        gate.set("access", (200, Self.view(Self.closed)))
        let stop = try made(gate)
        await stop.look()
        #expect(stop.state == .stopped)
        #expect(try gate.bodies("access/close").isEmpty)
    }
}
