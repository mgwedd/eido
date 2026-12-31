import Foundation

/// Pure functions behind the Ask views, kept out of SwiftUI so tests can reach them.
enum AskPresentation {
    struct Part: Equatable {
        let text: String
        /// The citation tag when this part is a source reference such as `[M1]`.
        let tag: String?
    }

    private static var tagPattern: Regex<Substring> { /\[[A-Za-z]+\d+\]/ }

    /// Splits an answer into prose and source references. Only a tag the response cites is a
    /// reference; any other bracketed text stays prose.
    static func parts(of result: AskAnswer) -> [Part] {
        let known = Set(result.citations.map(\.tag))
        var parts: [Part] = []
        var cursor = result.answer.startIndex
        for match in result.answer.matches(of: tagPattern) {
            let text = String(result.answer[match.range])
            let tag = String(text.dropFirst().dropLast())
            guard known.contains(tag) else { continue }
            if cursor < match.range.lowerBound {
                parts.append(Part(text: String(result.answer[cursor..<match.range.lowerBound]), tag: nil))
            }
            parts.append(Part(text: text, tag: tag))
            cursor = match.range.upperBound
        }
        if cursor < result.answer.endIndex {
            parts.append(Part(text: String(result.answer[cursor...]), tag: nil))
        }
        return parts
    }

    /// Whether the answer shows what a search produced: sources, counts and the coverage line.
    /// A chat reply searched nothing (core sends zeros labelled "nothing searched"), so it shows
    /// its text only. Every other route, and an answer with no route, shows them.
    static func showsSearchDetails(of result: AskAnswer) -> Bool {
        result.route != .chat
    }

    /// Figures that are search counts: the reference names the coverage field and the value is
    /// that field's value. A number the model wrote in prose never qualifies.
    static func computedFigures(of result: AskAnswer) -> [AskAnswer.Figure] {
        result.figures.filter {
            $0.location == "/coverage/\($0.key.rawValue)" && $0.value == result.coverage[$0.key]
        }
    }

    /// The follow-ups worth showing: only an answered reply offers them.
    static func followUps(of result: AskAnswer) -> [AskAnswer.FollowUp] {
        result.status == .answered ? result.followUps ?? [] : []
    }

    /// Where the owner's items were read for an answer, in the words the web app uses. Nil when
    /// nothing was sent out and nothing of the owner's is in it.
    static func readers(of result: AskAnswer) -> String? {
        readers(
            readBy: result.readBy, alsoAsked: result.alsoAsked, cites: !result.citations.isEmpty,
            answered: result.status != .refused)
    }

    /// The same line for a stored answer. A question or a digest has none.
    static func readers(of turn: Conversation.Turn) -> String? {
        guard turn.role == .assistant else { return nil }
        return readers(
            readBy: turn.readBy, alsoAsked: turn.alsoAsked, cites: turn.sources?.isEmpty == false,
            answered: !turn.text.isEmpty)
    }

    private static func readers(
        readBy: AskReader?, alsoAsked: [AskReader]?, cites: Bool, answered: Bool
    ) -> String? {
        let others = alsoAsked ?? []
        if let readBy {
            let line = "\(partyName(readBy.party)) read \(itemCount(readBy.items)) for this answer."
            return others.isEmpty ? line : line + " " + sent(others) { String($0) } + " too."
        }
        if !others.isEmpty {
            return sent(others, count: itemCount) + "." + (answered ? " Your Mac wrote this answer." : "")
        }
        return cites ? "Written on your Mac" : nil
    }

    /// "OpenAI was sent 3 items, Gemini 2 and Proton Lumo 1".
    private static func sent(_ readers: [AskReader], count: (Int) -> String) -> String {
        var words: [String] = []
        for reader in readers {
            let name = partyName(reader.party)
            words.append(
                words.isEmpty ? "\(name) was sent \(count(reader.items))" : "\(name) \(reader.items)")
        }
        guard words.count > 1, let last = words.popLast() else { return words.first ?? "" }
        return words.joined(separator: ", ") + " and " + last
    }

    private static func itemCount(_ count: Int) -> String {
        "\(count) \(count == 1 ? "item" : "items")"
    }

    /// An AI outside eido as the access rules name it. One this app does not know shows its id.
    private static func partyName(_ party: String) -> String {
        switch party {
        case "apple": "Apple’s model"
        case "lumo": "Proton Lumo"
        case "anthropic": "Anthropic"
        case "openai": "OpenAI"
        case "gemini": "Gemini"
        default: party
        }
    }

    /// The web screen that shows a proposed intent: the approval queue when the owner must sign
    /// it, Activity when the gate ran it on its own policy. Nil for a forbidden intent, which was
    /// not stored and has nothing to open.
    static func destination(for result: IntentProposalResult) -> WebDestination? {
        switch result.tier {
        case .approval: .queue
        case .auto: .activity
        case .forbidden: nil
        }
    }

    /// The plain sentence for a failed question, shown and spoken.
    static func message(for failure: AskModel.Failure) -> String {
        switch failure {
        case .offline: "Ask needs a connection to the Mac."
        case .modelUnavailable: "Ask could not reach the local model. Check the Mac and try again."
        case .refused: "Eido refused this question. Try again."
        }
    }

    static func label(for key: AskAnswer.Figure.Key) -> String {
        switch key {
        case .matched: "Matched"
        case .searched: "Searched"
        case .readInFull: "Read in full"
        }
    }

    /// A citation's one-line label: its title, else where it came from.
    static func label(for citation: AskAnswer.Citation) -> String {
        if let title = citation.title, !title.isEmpty { return title }
        return citation.source
    }

    // MARK: Search snippets

    /// Core marks matched text in a snippet between U+E000 and U+E001 (private-use characters).
    static let matchStart: Character = "\u{E000}"
    static let matchEnd: Character = "\u{E001}"

    /// The snippet as styled text, with each matched run in bold. Markers never show.
    static func highlighted(snippet: String) -> AttributedString {
        var result = AttributedString()
        var bold = false
        var run = ""
        func flush() {
            guard !run.isEmpty else { return }
            var piece = AttributedString(run)
            if bold { piece.inlinePresentationIntent = .stronglyEmphasized }
            result.append(piece)
            run = ""
        }
        for character in snippet {
            switch character {
            case matchStart: flush(); bold = true
            case matchEnd: flush(); bold = false
            default: run.append(character)
            }
        }
        flush()
        return result
    }
}
