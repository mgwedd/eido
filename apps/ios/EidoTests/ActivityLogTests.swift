import Foundation
import Testing

@testable import Eido

/// Rows of a record as a test writes them.
func activityRow(
    _ seq: Int, _ action: String, _ target: String, by shown: String = "auto", _ description: String? = nil,
    title: String? = nil, undo: String = "none", at: String = "2026-05-10T09:00:00.000Z"
) -> ActivityEntry {
    ActivityEntry(
        seq: seq, ts: at, displayActor: shown, action: action, target: target,
        detailHash: String(repeating: "a", count: 64), undo: undo, description: description, title: title,
        thingsTodoId: nil)
}

struct ActivityDaysTests {
    private let water = [
        activityRow(4, "execute", "water", "Added a to-do in Things", title: "Water the plants", undo: "available"),
        activityRow(3, "execute.started", "water", title: "Water the plants"),
        activityRow(2, "intent.transition", "water", "Allowed by your rules", title: "Water the plants"),
        activityRow(1, "intent.proposed", "water", title: "Water the plants"),
    ]

    @Test("a change is one line for how it ended, not one for every step")
    func oneLine() {
        let deeds = ActivityDays.deeds(water)
        #expect(deeds.map(\.id) == [4])
        #expect(deeds.first?.group == .alone)
        #expect(deeds.first?.title(nil) == "Water the plants")
        #expect(deeds.first?.undo == .available)
    }

    @Test("an undone change stays one line and offers no second undo")
    func undone() {
        var rows = water
        rows[0] = activityRow(4, "execute", "water", "Added a to-do in Things", undo: "done")
        let deeds = ActivityDays.deeds([activityRow(5, "undo", "water")] + rows)
        #expect(deeds.map(\.note) == ["undone"])
        #expect(deeds.map(\.undo) == [.done])
    }

    @Test("who decided puts a change among theirs, and one that was only let go is not among what eido did", arguments: [
        ("You rejected it", "you", ActivityDeed.Group.yours, "you said no" as String?),
        ("You approved it", "you", .yours, "you approved it"),
        ("Already done in Things, so eido let it go", "gate", .other, "you had done it"),
        ("Not allowed by your rules", "gate", .other, "your rules do not allow it"),
        ("Your rules no longer let this be done, so eido let it go", "gate", .other, "your rules do not allow it"),
        ("Asked for again meanwhile, so eido let this one go", "gate", .other, "it was asked for again"),
        ("Stopped, because it no longer matched what was shown", "gate", .stopped, nil),
    ])
    func decisions(sentence: String, actor: String, group: ActivityDeed.Group, note: String?) {
        let deeds = ActivityDays.deeds([
            activityRow(3, "intent.transition", "a", by: actor, sentence),
            activityRow(2, "intent.transition", "a", "Asked for your approval"), activityRow(1, "intent.proposed", "a"),
        ])
        #expect(deeds.map(\.group) == [group])
        #expect(deeds.first?.note == note)
    }

    @Test("a change that waits, was replaced by an edit or needs the owner is not among the days")
    func leftOut() {
        let rows = [
            activityRow(5, "alert.hash_mismatch", "altered", by: "you"),
            activityRow(4, "intent.transition", "edited", by: "you", "Replaced by your edit"),
            // Allowed and not run yet.
            activityRow(1, "intent.transition", "allowed", "Allowed by your rules"),
            activityRow(3, "intent.transition", "waits", "Asked for your approval"),
            activityRow(2, "intent.proposed", "waits"),
        ]
        #expect(ActivityDays.deeds(rows, hidden: ["altered"]).isEmpty)
        #expect(ActivityDays.deeds(rows).map(\.group) == [.stopped])
    }

    @Test("rows about no change stay in the record, reads apart, and an alert is never folded away")
    func otherRows() {
        let deeds = ActivityDays.deeds([
            activityRow(4, "session.created", "phone", by: "gate"), activityRow(3, "things.read.items", "things"),
            activityRow(2, "connector.disabled_auth_failed", "gmail", by: "gate"),
            activityRow(1, "alert.approval_mismatch", "batch:1", by: "gate"),
        ])
        #expect(deeds.map(\.group) == [.other, .read, .other, .stopped])
        #expect(deeds.map(\.note) == [nil, nil, "Gmail", nil])
        #expect(deeds.allSatisfy { $0.intentId == nil })
    }

    @Test("days split at midnight where the owner is, and name today and yesterday")
    func days() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "America/New_York"))
        let now = try #require(ISODate.parse("2026-05-10T15:00:00.000Z"))
        let days = ActivityDays.days([
            activityRow(4, "execute", "a", at: "2026-05-10T04:00:00.000Z"),
            activityRow(3, "execute", "b", at: "2026-05-10T03:59:59.000Z"),
            activityRow(2, "execute", "c", at: "2026-05-08T15:00:00.000Z"),
            activityRow(1, "execute", "d", at: "2026-05-08T14:00:00.000Z"),
        ], now: now, calendar: calendar)
        #expect(days.map { $0.deeds.map(\.id) } == [[4], [3], [2, 1]])
        #expect(days.prefix(2).map(\.label) == ["Today", "Yesterday"])
    }
}

/// Serves a record of `count` rows the way the gate pages it.
private final class ActivityFakeRecord: @unchecked Sendable {
    private let lock = NSLock()
    private var _rows: [Int]
    private var _isDown = false
    private var _listFails = false
    private let action: String

    init(count: Int, action: String = "execute") {
        _rows = Array(1...count)
        self.action = action
    }

    func grow(by count: Int) { lock.withLock { _rows += (_rows.count + 1)...(_rows.count + count) } }
    func configure(isDown: Bool = false, listFails: Bool = false) {
        lock.withLock { (_isDown, _listFails) = (isDown, listFails) }
    }

    lazy var transport = FakeTransport { [self] request in
        let (rows, isDown, listFails) = lock.withLock { (_rows, _isDown, _listFails) }
        if isDown { throw URLError(.notConnectedToInternet) }
        guard request.url?.path == "/api/gate/audit" else {
            return listFails ? (500, Data()) : (200, Data(#"{"items":[]}"#.utf8))
        }
        let query = URLComponents(string: request.url?.absoluteString ?? "")?.queryItems ?? []
        let before = query.first { $0.name == "before" }?.value.flatMap { Int($0) } ?? Int.max
        let found = rows.reversed().filter { $0 < before }
        var body: [String: Any] = ["entries": found.prefix(50).map { seq -> [String: Any] in
            [
                "seq": seq, "ts": "2026-05-10T09:00:00.000Z", "actor": "executor", "displayActor": "auto",
                "undo": "none", "action": action, "target": "change-\(seq)", "detailHash": "a",
            ]
        }]
        if found.count > 50 { body["nextBefore"] = found[49] }
        return (200, try JSONSerialization.data(withJSONObject: body))
    }
}

@MainActor
struct ActivityLogTests {
    private func made(_ record: ActivityFakeRecord) throws -> ActivityLog {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let api = APIClient(origin: origin, transport: record.transport)
        return ActivityLog(gate: GateClient(api: api), core: CoreClient(api: api))
    }

    private func ids(_ log: ActivityLog) -> [Int] { log.days.flatMap(\.deeds).map(\.id) }

    @Test("older pages follow without a gap or a repeat, until there are none")
    func pages() async throws {
        let log = try made(ActivityFakeRecord(count: 120))
        try await log.refresh()
        #expect(ids(log) == Array((71...120).reversed()))
        await log.showEarlier()
        await log.showEarlier()
        #expect(ids(log) == Array((1...120).reversed()))
        #expect(log.cursor == nil)
    }

    @Test("a new read keeps the older pages that join it")
    func refreshKeeps() async throws {
        let record = ActivityFakeRecord(count: 120)
        let log = try made(record)
        try await log.refresh()
        await log.showEarlier()
        record.grow(by: 3)
        try await log.refresh()
        #expect(ids(log) == Array((21...123).reversed()))
        await log.showEarlier()
        #expect(ids(log) == Array((1...123).reversed()))
    }

    @Test("when more is new than one page holds, no gap is hidden")
    func refreshGap() async throws {
        let record = ActivityFakeRecord(count: 60)
        let log = try made(record)
        try await log.refresh()
        record.grow(by: 80)
        try await log.refresh()
        #expect(ids(log) == Array((91...140).reversed()))
        await log.showEarlier()
        #expect(ids(log) == Array((41...140).reversed()))
    }

    @Test("an older page that can't be read keeps the rows and can be asked for again")
    func earlierFails() async throws {
        let record = ActivityFakeRecord(count: 60)
        let log = try made(record)
        try await log.refresh()
        record.configure(isDown: true)
        await log.showEarlier()
        #expect(log.more == .failed)
        #expect(ids(log).count == 50)
        record.configure()
        await log.showEarlier()
        #expect(ids(log).count == 60)
    }

    @Test("when only the list of stopped changes fails, the days still show and it says so")
    func issuesFail() async throws {
        let record = ActivityFakeRecord(count: 2)
        record.configure(listFails: true)
        let log = try made(record)
        try await log.refresh()
        #expect(log.issuesFailed)
        #expect(ids(log) == [2, 1])
    }

    @Test("a record with only sign-ins is searched a few pages back, not to its start")
    func fill() async throws {
        let record = ActivityFakeRecord(count: 500, action: "session.created")
        let log = try made(record)
        try await log.refresh()
        await log.fill()
        await log.fill()
        #expect(ids(log).count == 200)
    }

    @Test("reads are asked for only when the owner wants them")
    func reads() async throws {
        let record = ActivityFakeRecord(count: 2)
        let log = try made(record)
        try await log.refresh()
        log.toggleReads()
        #expect(log.isSwitching)
        try await log.refresh()
        #expect(!log.isSwitching)
        let queries = record.transport.requests.filter { $0.url?.path == "/api/gate/audit" }.map { $0.url?.query }
        #expect(queries == ["limit=50&view=actions", "limit=50"])
    }
}
