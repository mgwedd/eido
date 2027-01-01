import Foundation

/// The demo's memories and routines, both made up. Changes are kept for as long as the demo is open.
enum DemoKept {
    struct State {
        var memories: [[String: JSONValue]]
        var routines: [JSONValue]
        var suggested: [JSONValue]
        /// Counts the saved lists, so each has a hash of its own.
        var version = 1
        /// Counts the memories added here, for their ids.
        var added = 0

        init(now: Date) {
            func daysAgo(_ days: Double) -> JSONValue { demoStamp(now.addingTimeInterval(-days * 86_400)) }
            memories = [
                [
                    "id": "11111111-0000-4000-8000-000000000001", "text": "I like meetings after 10 in the morning.",
                    "origin": "chat", "savedAt": daysAgo(9), "suggestsRule": false,
                ],
                [
                    "id": "11111111-0000-4000-8000-000000000002", "text": "Keep my emails short and plain.",
                    "origin": "list", "savedAt": daysAgo(20), "suggestsRule": false,
                ],
            ]
            routines = [
                [
                    "id": "demo-brief", "name": "Morning brief", "on": true,
                    "when": [
                        "type": "time", "time": "07:00", "missed": "once",
                        "repeat": ["every": "week", "days": [1, 2, 3, 4, 5], "step": 1],
                    ],
                    "steps": [["do": "brief"]], "alert": true,
                ],
                [
                    "id": "demo-meter", "name": "Meter reading", "on": false,
                    "when": [
                        "type": "time", "time": "09:00", "missed": "once",
                        "repeat": ["every": "month", "day": 1, "step": 1],
                    ],
                    "steps": [["do": "todo", "title": "Read the gas meter"]], "alert": false,
                ],
            ]
            suggested = [
                [
                    "id": "demo-suggestion", "at": daysAgo(1),
                    "routine": [
                        "id": "demo-friday", "name": "Friday look ahead", "on": false,
                        "when": [
                            "type": "time", "time": "16:00", "missed": "skip",
                            "repeat": ["every": "week", "days": [5], "step": 1],
                        ],
                        "steps": [["do": "ask", "question": "What is due next week?"]], "alert": true,
                    ],
                ],
            ]
        }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        memories(request, &world) ?? routines(request, &world)
    }

    private static func memories(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/memories") {
            return .ok(["memories": .array(world.kept.memories.map(JSONValue.object)), "most": 100])
        }
        if request.matches("POST", "/api/core/memories") {
            guard let text = request.body["text"]?.string else { return .refuse(422, "invalid_request") }
            world.kept.added += 1
            let memory: [String: JSONValue] = [
                "id": .string("22222222-0000-4000-8000-\(String(format: "%012d", world.kept.added))"),
                "text": .string(text), "origin": "list", "savedAt": demoStamp(world.now), "suggestsRule": false,
            ]
            world.kept.memories.insert(memory, at: 0)
            return .ok(.object(memory))
        }
        let isChange = request.matches("PATCH", "/api/core/memories/*")
        guard isChange || request.matches("DELETE", "/api/core/memories/*") else { return nil }
        guard let index = world.kept.memories.firstIndex(where: { $0["id"]?.string == request.path.last })
        else { return .refuse(404, "not_found") }
        guard world.kept.memories[index]["text"] == request.body["was"] else { return .refuse(409, "conflict") }
        if isChange {
            guard let text = request.body["text"]?.string else { return .refuse(422, "invalid_request") }
            world.kept.memories[index]["text"] = .string(text)
            world.kept.memories[index]["changedAt"] = demoStamp(world.now)
            return .ok(.object(world.kept.memories[index]))
        }
        world.kept.memories.remove(at: index)
        return .ok([:])
    }

    private static func routines(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/routines") { return .ok(view(world)) }
        if request.matches("GET", "/api/core/routines") {
            let zone = TimeZone.current.identifier
            let next = demoStamp(world.at(7, day: 1))
            let states: [JSONValue] = world.kept.routines.map { routine in
                var state: [String: JSONValue] = ["id": routine["id"] ?? .null, "runs": 0, "history": []]
                if routine["on"]?.bool == true { state["next"] = next }
                return .object(state)
            }
            return .ok(["timezone": .string(zone), "routines": .array(states)])
        }
        if request.matches("POST", "/api/gate/routines/save") {
            guard request.body["replaces"]?.string == hash(world), let list = request.body["routines"]?.items
            else { return .refuse(409, "conflict") }
            world.kept.routines = list
            let held = Set(list.compactMap { $0["id"]?.string })
            world.kept.suggested.removeAll { held.contains($0["routine"]?["id"]?.string ?? "") }
            world.kept.version += 1
            return .ok(view(world))
        }
        if request.matches("POST", "/api/gate/routines/suggestions/decline") {
            world.kept.suggested.removeAll { $0["id"] == request.body["id"] }
            return .ok(view(world))
        }
        return nil
    }

    private static func hash(_ world: DemoWorld) -> String {
        let number = String(world.kept.version)
        return String(repeating: "0", count: 64 - number.count) + number
    }

    private static func view(_ world: DemoWorld) -> JSONValue {
        let since = demoStamp(world.now.addingTimeInterval(-86_400))
        let held = world.kept.routines.map { routine -> JSONValue in
            ["routine": routine, "since": since, "endsSince": since]
        }
        return [
            "verified": true, "hash": .string(hash(world)), "routines": .array(held),
            "suggested": .array(world.kept.suggested), "proposals": [],
        ]
    }
}
