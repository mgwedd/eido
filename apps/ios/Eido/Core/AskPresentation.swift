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

    /// The setting a proposed change is about, named here and not in core's words.
    static func title(of proposal: AskAnswer.SettingsProposal) -> String {
        if let name = connector(of: proposal) { return KnownConnector.name(name) }
        return switch proposal.ceremony.target {
        case "inference-routes": "AI model"
        case "settings-tools": "Settings tools"
        case "file-roots": "Folders"
        default: "A setting"
        }
    }

    /// The connection whose new rules a proposed change asks to allow. Its card here lists all of them.
    static func connector(of proposal: AskAnswer.SettingsProposal) -> String? {
        proposal.ceremony.purpose == "manifest.pin" ? proposal.ceremony.target : nil
    }

    /// Said of every other change to a setting. This app has no card that lists all it would do, so it
    /// offers no button for one.
    static let confirmedOnMac = "Nothing has changed. To read all it changes and confirm it, ask for it in eido on your Mac."

    /// Whether an answer proposes a change that only eido on the Mac can confirm.
    static func hasChangeForMac(_ result: AskAnswer) -> Bool {
        (result.proposals ?? []).contains { connector(of: $0) == nil }
    }

    /// What became of a proposed intent: it waits for the owner, or the gate ran it on its own
    /// policy. A forbidden intent was not stored, so there is nothing to open.
    static func outcome(of result: IntentProposalResult) -> AskModel.Proposal {
        switch result.tier {
        case .approval: .waiting(result.id)
        case .auto: .ran(result.id)
        case .forbidden: .failed
        }
    }

    static let stopped = "Stopped. If this asked for a change, it may have gone through."

    /// The plain sentence for a failed question, shown and spoken.
    static func message(for failure: AskModel.Failure) -> String {
        switch failure {
        case .offline: "Can't reach your Mac."
        case .modelUnavailable: "eido could not answer. The AI on your Mac may still be starting."
        case .refused: "eido turned this question down. Try again."
        case .unclear: ProposalWords.unclear
        }
    }

    /// What VoiceOver says once a question has its answer. Nil while it is on its way, for an answer read
    /// back from before, and for one the voice reads aloud itself.
    static func announcement(for entry: AskModel.Entry) -> String? {
        guard !entry.isSpoken else { return nil }
        if let request = entry.request {
            switch request.step {
            case .sending: return nil
            case .failed(let text): return text
            case .unclear: return ProposalWords.unclear
            case .answered(let result):
                return ProposalQuestion(result)?.text ?? ProposalWords.nothing(result)
                    ?? [ProposalWords.summary(result.intents), ProposalWords.rest(result)].compactMap(\.self).joined(separator: ". ")
            }
        }
        switch entry.state {
        case .answered(let answer): return SpokenText.make(from: answer)
        case .failed(let failure): return message(for: failure)
        case .pending, .streaming, .restored, .stopped: return nil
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
        if let title = citation.title, !title.isEmpty { return ApprovalText.line(title) }
        return DocumentText.place(citation.source)
    }

    // MARK: Search snippets

    /// Core marks matched text in a snippet between U+E000 and U+E001 (private-use characters).
    static let matchStart: Unicode.Scalar = "\u{E000}"
    static let matchEnd: Unicode.Scalar = "\u{E001}"

    /// The snippet as one line of styled text, with each matched run in bold. Markers never show.
    static func highlighted(snippet: String) -> AttributedString {
        var result = AttributedString()
        var bold = false
        var run = String.UnicodeScalarView()
        func flush() {
            guard !run.isEmpty else { return }
            var piece = AttributedString(ApprovalText.line(String(run)))
            if bold { piece.inlinePresentationIntent = .stronglyEmphasized }
            result.append(piece)
            run = String.UnicodeScalarView()
        }
        for scalar in snippet.unicodeScalars {
            switch scalar {
            case matchStart: flush(); bold = true
            case matchEnd: flush(); bold = false
            // It is cut out of a longer text, whose lines run on here.
            case "\n", "\r": run.append(" ")
            default: run.append(scalar)
            }
        }
        flush()
        return result
    }
}
