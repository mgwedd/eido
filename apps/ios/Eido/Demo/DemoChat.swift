import Foundation

/// The demo's conversation: a few questions it has answers for, written out as core streams them,
/// and an honest reply to the rest.
enum DemoChat {
    struct State {
        init(now: Date) {}
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/conversations") { return .ok(["conversations": []]) }
        return nil
    }

    /// The events of one answer, in the shape of core's `/ask` stream.
    static func stream(_ request: DemoRequest, _ world: inout DemoWorld) -> [String] {
        let question = request.body["question"]?.string ?? ""
        let answer = reply(to: question.lowercased())
        var events = answer.text.split(separator: " ", omittingEmptySubsequences: false).enumerated()
            .map { index, word in event("delta", ["text": .string(index == 0 ? String(word) : " \(word)")]) }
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
                    source("M1", id: "demo-mail-workshop", from: "mail", title: "Thursday workshop"),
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
