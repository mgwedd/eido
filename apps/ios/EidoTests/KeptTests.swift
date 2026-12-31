import Foundation
import Testing

@testable import Eido

@MainActor
struct TypedWordsTests {
    private func after(_ changes: [String]) -> Bool {
        var typed = TypedWords()
        var box = ""
        for next in changes {
            typed.changed(from: box, to: next)
            box = next
        }
        return typed.isTyped
    }

    @Test("words typed one by one, with deletions and a double-space full stop, are typed")
    func keystrokes() {
        #expect(after(["H", "Hi", "H", "Ha", "Ha ", "Ha  "]))
        #expect(after(["a", "ab", "ab ", "ab. "]))
    }

    @Test(
        "more than one character at once is never typed, and stays so until the box is empty",
        arguments: [["remember this"], ["I ", "I like tea"], ["t", "te", "teh", "the "]])
    func inserted(changes: [String]) {
        #expect(!after(changes))
        #expect(!after(changes + [changes[changes.count - 1] + "x"]))
        #expect(after(changes + ["", "o"]))
    }

    @Test("a question put in the box by the app is sent without the typed mark, one typed there with it")
    func sent() async throws {
        let server = FakeServer(origin: try #require(ServerOrigin(parsing: "https://eido.example.invalid")), now: Date())
        let ask = AskModel(
            core: CoreClient(api: APIClient(origin: server.origin, transport: server.transport)), onRefused: { false })
        ask.draft = "h"
        ask.draft = "hi"
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        ask.put("hi")
        ask.send()
        #expect(await waitUntil { !ask.isPending })
        let marks = server.transport.requests.compactMap { request in
            request.url?.path == "/api/core/ask"
                ? request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) } : nil
        }.map { $0["typed"]?.bool }
        #expect(marks == [true, nil])
    }
}

struct RoutineWordsTests {
    @Test("a routine reads as one sentence, the same as on the web")
    func sentence() {
        let routine: JSONValue = [
            "when": [
                "type": "time", "time": "09:05", "missed": "once",
                "repeat": ["every": "week", "days": [5, 1], "step": 2],
            ],
            "steps": [["do": "brief"], ["do": "todo", "title": "Read the meter"]],
            "alert": false, "ends": ["type": "runs", "runs": 3],
        ]
        #expect(
            RoutineWords.sentence(routine)
                == "On Mondays and Fridays, every other week at 9:05 AM, make my morning brief and add the to-do "
                    + "\u{201C}Read the meter\u{201D}, then show it quietly, 3 times.")
    }

    @Test(
        "when it runs",
        arguments: [
            (
                JSONValue.object([
                    "type": "time", "time": "00:00", "repeat": ["every": "month", "day": 31, "step": 1],
                ]), "on the last day of every month at 12:00 AM"
            ),
            (
                .object(["type": "bill", "daysBefore": 1, "time": "13:30"]),
                "1 day before a bill is due, at 1:30 PM"
            ),
            (
                .object(["type": "mail", "answers": true, "people": ["name": "Rowan", "match": []]]),
                "when Rowan answers a mail of mine"
            ),
        ])
    func when(value: JSONValue, words: String) {
        #expect(RoutineWords.when(value) == words)
    }

    @Test("a routine with a part this app does not know has no sentence, so it is not turned on from here")
    func unknown() {
        let routine: JSONValue = [
            "when": ["type": "mail", "answers": true], "steps": [["do": "brief"], ["do": "pay"]], "alert": true,
        ]
        #expect(RoutineWords.sentence(routine) == nil)
    }

    @Test("what a draft still needs is asked for once each")
    func needs() throws {
        let draft = try JSONDecoder().decode(
            RoutineDraft.self,
            from: Data(#"{"needs":[{"what":"to","step":0},{"what":"to","step":1},{"what":"ends"}]}"#.utf8))
        #expect(draft.missing == "Say it again with the address to send to and when it ends.")
    }
}

/// The demo's memories and routines, read and changed through the app's own client.
@MainActor
struct KeptDemoTests {
    private let api = APIClient(origin: DemoServer.origin, transport: DemoServer())

    @Test("a memory is changed only from the words that were on screen")
    func memories() async throws {
        let list: MemoryList = try await api.get("/api/core/memories")
        let first = try #require(list.memories.first)
        await #expect(throws: SettingsRefusal.self) {
            let _: Memory = try await api.change(
                .patch, "/api/core/memories/\(first.id)", body: ["text": "Other", "was": "Not this"])
        }
        let changed: Memory = try await api.change(
            .patch, "/api/core/memories/\(first.id)", body: ["text": "After 11.", "was": first.text])
        #expect(changed.text == "After 11.")
        #expect(changed.changedAt != nil)
    }

    @Test("pausing a routine sends every other field back, and an outdated list is turned down")
    func routines() async throws {
        let view: GateRoutines = try await api.get(RoutineSaving.gatePath)
        let brief = try #require(view.routines.first)
        let paused = RoutineSaving.placing(
            RoutineSaving.switched(brief.routine, on: false), in: view.routines.map(\.routine))
        let saved = try await RoutineSaving.save(paused, replaces: view.hash, api: api)
        #expect(saved.routines.first?.routine["on"] == false)
        #expect(saved.routines.first?.routine["when"] == brief.routine["when"])
        do {
            _ = try await RoutineSaving.save(paused, replaces: view.hash, api: api)
            Issue.record("an outdated list was saved")
        } catch {
            #expect(RoutinesModel.words(for: error).hasPrefix("Your routines changed since"))
        }
    }
}

struct SetupAndUpdateRouteTests {
    @Test("a version eido went back from is said to be so, and is not called up to date")
    func wentBack() throws {
        let text = #"{"daily":true,"looking":false,"lookedAt":"2026-12-30T08:00:00.000Z","wentBackFrom":"abc"}"#
        let update = try JSONDecoder().decode(EidoUpdate.self, from: Data(text.utf8))
        #expect(UpdateModel.standing(update) == .wentBack)
    }

    @Test("once eido is set up, what is left is something to look at, not a step of the setup")
    func settled() {
        #expect(SetupModel.title(left: 2, settled: true) == "2 things to look at")
        #expect(SetupModel.title(left: 0, settled: true) == "What eido can do")
        #expect(SetupModel.title(left: 2) == "2 steps left")
    }
}
