import Foundation

/// One `event:` and `data:` block of a server-sent event stream.
struct ServerSentEvent: Equatable, Sendable {
    let name: String
    let data: String
}

/// Reads server-sent events from bytes that arrive in pieces of any size. A piece may end inside
/// a line or inside a multi-byte character; the reader holds the incomplete line until the rest
/// arrives. A blank line ends an event, an event with no `data:` line is dropped, and a line that
/// starts with `:` (a comment) or names another field is ignored.
struct ServerSentEventReader: Sendable {
    private var pending = Data()
    private var name = "message"
    private var data: [String] = []

    /// The events completed by `chunk`, in order.
    mutating func feed(_ chunk: Data) -> [ServerSentEvent] {
        pending.append(chunk)
        var events: [ServerSentEvent] = []
        while let newline = pending.firstIndex(of: 0x0A) {
            var line = pending[pending.startIndex..<newline]
            pending = Data(pending[pending.index(after: newline)...])
            if line.last == 0x0D { line = line.dropLast() }
            if let event = consume(String(decoding: line, as: UTF8.self)) { events.append(event) }
        }
        return events
    }

    private mutating func consume(_ line: String) -> ServerSentEvent? {
        if line.isEmpty {
            defer { name = "message"; data = [] }
            return data.isEmpty ? nil : ServerSentEvent(name: name, data: data.joined(separator: "\n"))
        }
        if line.hasPrefix("event:") {
            name = line.dropFirst("event:".count).trimmingCharacters(in: .whitespaces)
        } else if line.hasPrefix("data:") {
            var value = line.dropFirst("data:".count)
            if value.first == " " { value = value.dropFirst() }
            data.append(String(value))
        }
        return nil
    }
}
