import Foundation
import Testing

@testable import Eido

struct ServerSentEventsTests {
    private func feed(_ chunks: [String]) -> [ServerSentEvent] {
        var reader = ServerSentEventReader()
        return chunks.flatMap { reader.feed(Data($0.utf8)) }
    }

    @Test("an event ends at its blank line, with the name and data it carried")
    func oneEvent() {
        #expect(feed(["event: delta\ndata: {\"text\":\"Hi\"}\n\n"]) == [
            ServerSentEvent(name: "delta", data: #"{"text":"Hi"}"#),
        ])
    }

    @Test("an event cut anywhere across chunks reads the same as one chunk")
    func splitChunks() {
        let whole = "event: delta\ndata: {\"text\":\"a\"}\n\nevent: final\ndata: {}\n\n"
        let expected = [
            ServerSentEvent(name: "delta", data: #"{"text":"a"}"#),
            ServerSentEvent(name: "final", data: "{}"),
        ]
        for cut in whole.indices {
            let parts = [String(whole[..<cut]), String(whole[cut...])]
            #expect(feed(parts) == expected, "cut at \(whole.distance(from: whole.startIndex, to: cut))")
        }
    }

    @Test("a multi-byte character split between chunks is not damaged")
    func splitCharacter() {
        let bytes = Array("data: {\"text\":\"caf\u{e9}\"}\n\n".utf8)
        let cut = bytes.firstIndex(of: 0xC3)! + 1  // between the two bytes of the e-acute
        var reader = ServerSentEventReader()
        let events = reader.feed(Data(bytes[..<cut])) + reader.feed(Data(bytes[cut...]))
        #expect(events == [ServerSentEvent(name: "message", data: "{\"text\":\"caf\u{e9}\"}")])
    }

    @Test("CRLF line ends, comments, unknown fields and a missing space after the colon")
    func lineForms() {
        #expect(feed([": ping\r\nretry: 5\r\nevent:error\r\ndata:{\"code\":\"busy\"}\r\n\r\n"]) == [
            ServerSentEvent(name: "error", data: #"{"code":"busy"}"#),
        ])
    }

    @Test("a block with no data line is dropped and the next event starts clean")
    func noData() {
        #expect(feed(["event: delta\n\ndata: x\n\n"]) == [ServerSentEvent(name: "message", data: "x")])
    }

    @Test("several data lines join with a newline")
    func multiData() {
        #expect(feed(["data: a\ndata: b\n\n"]) == [ServerSentEvent(name: "message", data: "a\nb")])
    }

    @Test("an event that never reaches its blank line is not delivered")
    func unfinished() {
        #expect(feed(["event: final\ndata: {}\n"]).isEmpty)
    }
}
