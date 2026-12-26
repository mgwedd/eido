import Foundation

/// The demo's conversation: a few questions it has answers for, written out as core streams them,
/// and an honest reply to the rest.
enum DemoChat {
    struct State {
        fileprivate var proposals = 0
        /// What each question got, by its `askId`. One that comes again gets the same, and proposes nothing.
        fileprivate var answers: [String: [String]] = [:]
        fileprivate var stopped: Set<String> = []

        init(now: Date) {}
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/conversations") { return .ok(["conversations": []]) }
        if request.matches("POST", "/api/core/ask/stop") {
            // An answer of one event put a change in line, so it is told all the same.
            if let askId = request.body["askId"]?.string, world.chat.answers[askId]?.count != 1 {
                world.chat.stopped.insert(askId)
            }
            return DemoReply(status: 204, body: Data())
        }
        return nil
    }

    static func isStopped(_ request: DemoRequest, _ world: DemoWorld) -> Bool {
        request.body["askId"]?.string.map { world.chat.stopped.contains($0) } ?? false
    }

    /// What the owner asks to add to Things, or nil for any other question.
    private static func todo(in question: String) -> String? {
        for start in ["add ", "remind me to "] where question.lowercased().hasPrefix(start) {
            let title = question.dropFirst(start.count).trimmingCharacters(in: .whitespacesAndNewlines)
            return title.isEmpty ? nil : title.prefix(1).uppercased() + title.dropFirst()
        }
        return nil
    }

    /// Puts one to-do in line and says so, as core answers a request for a change.
    private static func proposed(_ title: String, _ world: inout DemoWorld) -> [String] {
        world.chat.proposals += 1
        let id = "demo-asked-\(world.chat.proposals)"
        let payload = DemoApprovals.canonical(["kind": "things.add_todo", "args": ["title": .string(title)]])
        world.approvals.waiting.append(DemoApprovals.Proposal(
            id: id, kind: "things.add_todo", payload: payload, createdAt: Date(), title: title))
        let intent: JSONValue = [
            "intentId": .string(id), "kind": "things.add_todo", "title": .string(title), "tier": "approval",
            "state": "pending", "activityHref": .string("/?open=done&intent=\(id)"),
        ]
        return [event("final", [
            "status": "answered", "answer": "Proposed 1 change. It waits for you.", "citations": [],
            "coverage": ["searched": 0, "matched": 0, "readInFull": 0, "label": "nothing searched"],
            "figures": [], "followUps": [], "possiblyTruncated": false, "route": "propose",
            "proposalResult": ["status": "proposed", "intents": [intent]],
        ])]
    }

    /// The events of one answer, in the shape of core's `/ask` stream.
    static func stream(_ request: DemoRequest, _ world: inout DemoWorld) -> [String] {
        let question = request.body["question"]?.string ?? ""
        guard let askId = request.body["askId"]?.string else { return written(for: question, &world) }
        if let known = world.chat.answers[askId] { return known }
        let events = written(for: question, &world)
        world.chat.answers[askId] = events
        return events
    }

    private static func written(for question: String, _ world: inout DemoWorld) -> [String] {
        if let title = todo(in: question) { return proposed(title, &world) }
        let answer = reply(to: question.lowercased())
        let words = answer.text.split(separator: " ", omittingEmptySubsequences: false).enumerated()
            .map { index, word in event("delta", ["text": .string(index == 0 ? String(word) : " \(word)")]) }
        let found = answer.sources.map { source -> JSONValue in
            ["documentId": source["documentId"] ?? "", "source": source["source"] ?? "", "title": source["title"] ?? ""]
        }
        var events = found.isEmpty ? words : [event("found", ["items": .array(found)])] + words
        events.append(event("final", [
            "status": "answered", "answer": .string(answer.text), "citations": .array(answer.sources),
            "coverage": [
                "searched": 214, "matched": .number(Double(answer.sources.count)),
                "readInFull": .number(Double(answer.sources.count)),
                "label": .string("Searched 214, read \(answer.sources.count) in full"),
            ],
            "figures": [], "possiblyTruncated": false, "route": .string(answer.sources.isEmpty ? "chat" : "search"),
        ]))
        return events
    }

    private static func event(_ name: String, _ data: JSONValue) -> String {
        let text = (try? JSONEncoder().encode(data)).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        return "event: \(name)\ndata: \(text)\n\n"
    }

    private static func reply(to question: String) -> (text: String, sources: [JSONValue]) {
        if question.contains("workshop") || question.contains("slides") {
            return (
                "The workshop is on Thursday at 10 AM [M1]. Ada asked for the slides by Wednesday evening, and the room holds 24 [D1].",
                [
                    source("M1", id: "demo-mail-workshop", from: "gmail", title: "Thursday workshop"),
                    source("D1", id: "demo-doc-room", from: "files", title: "Room booking.pdf"),
                ])
        }
        if question.contains("insurance") {
            return (
                "Your boat insurance runs to June 30 and costs $96 a month [D1].",
                [source("D1", id: "demo-doc-insurance", from: "files", title: "Boat insurance.pdf")])
        }
        return (
            "This is a demo, so I only know a few made-up things. Ask when the workshop is, or what the boat insurance costs. Everything opens the rest.",
            [])
    }

    private static func source(_ tag: String, id: String, from: String, title: String) -> JSONValue {
        [
            "tag": .string(tag), "documentId": .string(id), "source": .string(from), "sourceRef": .string(id),
            "title": .string(title), "injectionSuspected": false,
        ]
    }
}
