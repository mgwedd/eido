import Foundation

/// What is read aloud for an answer. The sources list, the figures and the coverage line stay on
/// screen; a citation tag such as `[M1]` is never read out.
enum SpokenText {
    static let noMatch = "Nothing in your mail, calendar or files matched."
    static let truncated = "This answer may be cut short."

    static func make(from answer: AskAnswer) -> String {
        var spoken: String
        if (answer.status == .noMatch || answer.status == .refused), answer.answer.isEmpty {
            spoken = answer.reason ?? noMatch
        } else {
            spoken = AskPresentation.parts(of: answer)
                .filter { $0.tag == nil }
                .map(\.text)
                .joined()
        }
        spoken = CardLinks.spoken(spoken)
        spoken = spoken.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        // Removing a tag leaves a space before the punctuation that followed it.
        spoken = spoken.replacing(/\s+([.,;:!?])/) { String($0.output.1) }
        if answer.possiblyTruncated, !spoken.isEmpty { spoken += " " + truncated }
        if AskPresentation.hasChangeForMac(answer) { spoken += " " + AskPresentation.confirmedOnMac }
        return spoken
    }
}
