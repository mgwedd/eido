import Foundation

/// A text cut by the offsets the Mac sends. They count UTF-16 units, not characters: an emoji is
/// two or more of them, and an accent can be one of its own.
struct CleanSource: Equatable, Sendable {
    let text: String
    private let units: [UInt16]

    init(_ text: String) {
        self.text = text
        units = Array(text.utf16)
    }

    var count: Int { units.count }

    func slice(_ from: Int, _ to: Int) -> String {
        guard from >= 0, from < to, to <= units.count else { return "" }
        return String(decoding: units[from..<to], as: UTF16.self)
    }

    /// True when every place of every detail lies in the text and cuts no character's code in two.
    /// An answer that fails this belongs to some other text, and nothing may be copied from it.
    func fits(_ details: [CleanDetail]) -> Bool {
        details.allSatisfy { detail in
            !detail.spans.isEmpty && detail.spans.allSatisfy { span in
                span.from >= 0 && span.from < span.to && span.to <= units.count
                    && !splitsPair(at: span.from) && !splitsPair(at: span.to)
            }
        }
    }

    /// Where a word stands, in capitals or not, also inside longer words.
    func places(of word: String) -> [CleanSpan] {
        let whole = text as NSString
        var places: [CleanSpan] = []
        var from = 0
        while from < whole.length {
            let found = whole.range(
                of: word, options: .caseInsensitive, range: NSRange(location: from, length: whole.length - from))
            guard found.location != NSNotFound, found.length > 0 else { break }
            places.append(CleanSpan(from: found.location, to: found.location + found.length))
            from = found.location + found.length
        }
        return places
    }

    private func splitsPair(at offset: Int) -> Bool {
        guard offset > 0, offset < units.count else { return false }
        return UTF16.isLeadSurrogate(units[offset - 1]) && UTF16.isTrailSurrogate(units[offset])
    }

    func isSpace(at offset: Int) -> Bool {
        guard units.indices.contains(offset), let scalar = Unicode.Scalar(units[offset]) else { return false }
        return scalar.properties.isWhitespace
    }

    func isLineEnd(at offset: Int) -> Bool { units.indices.contains(offset) && units[offset] == 0x0A }
}

/// A stretch of the text: as it is, or with a detail's stand-in over it.
struct CleanPiece: Equatable, Sendable {
    let from: Int
    let to: Int
    let hidden: CleanDetail?
}

/// A stretch as it is drawn, with what a tap on it does.
struct CleanRun: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case plain
        /// A word nobody found private. A tap hides `from` to `to` of the text everywhere.
        case word(from: Int, to: Int)
        /// A detail left in the open. A tap hides it.
        case shown(n: Int)
        /// A stand-in. A tap shows what it stands for; 0 is a password, which stays hidden.
        case standIn(n: Int)
    }

    let text: String
    let kind: Kind
}

/// Joining a clean text and cutting it up for the screen. Only strings: what is private was decided
/// on the Mac, and what is hidden by the dial and the owner's taps.
enum CleanText {
    static func standIn(_ detail: CleanDetail, letters: String) -> String {
        detail.isSecret ? "[password removed]" : "[\(detail.type) \(letters)\(detail.n)]"
    }

    /// The text from start to end with every hidden place covered. Where hidden places overlap, the
    /// longest that starts first covers the others in it; one that only reaches out of it adds its
    /// own stand-in, so no part of a hidden detail ever shows.
    static func pieces(length: Int, details: [CleanDetail], isHidden: (CleanDetail) -> Bool) -> [CleanPiece] {
        var covers: [CleanPiece] = []
        for detail in details where isHidden(detail) {
            covers += detail.spans.map { CleanPiece(from: $0.from, to: $0.to, hidden: detail) }
        }
        covers.sort { first, second in
            if first.from != second.from { return first.from < second.from }
            if first.to != second.to { return first.to > second.to }
            return first.hidden?.isSecret == true && second.hidden?.isSecret != true
        }
        var pieces: [CleanPiece] = []
        var at = 0
        for cover in covers where cover.to > at {
            if cover.from > at { pieces.append(CleanPiece(from: at, to: cover.from, hidden: nil)) }
            pieces.append(CleanPiece(from: max(at, cover.from), to: cover.to, hidden: cover.hidden))
            at = cover.to
        }
        if at < length { pieces.append(CleanPiece(from: at, to: length, hidden: nil)) }
        return pieces
    }

    static func joined(_ pieces: [CleanPiece], of source: CleanSource, letters: String) -> String {
        pieces.map { piece in
            piece.hidden.map { standIn($0, letters: letters) } ?? source.slice(piece.from, piece.to)
        }.joined()
    }

    /// The details whose stand-ins are in the text, each once, in order.
    static func standIns(in pieces: [CleanPiece]) -> [CleanDetail] {
        var seen: Set<String> = []
        return pieces.compactMap(\.hidden).filter { seen.insert($0.id).inserted }
    }

    /// How one detail stands in the clean text, which is not always what its own switch says: a
    /// hidden sentence takes everything in it along.
    enum Standing: Equatable { case standIn, inHiddenSentence, shown }

    static func standing(of detail: CleanDetail, in pieces: [CleanPiece]) -> Standing {
        if pieces.contains(where: { $0.hidden?.id == detail.id }) { return .standIn }
        let shows = detail.spans.contains { span in
            pieces.contains { $0.hidden == nil && $0.from < span.to && $0.to > span.from }
        }
        return shows ? .shown : .inHiddenSentence
    }

    /// Where to cut the text so that a long one is drawn in parts: after a line, or after a word in a
    /// very long line, and never inside a detail.
    static func chunks(of source: CleanSource, details: [CleanDetail], short: Int = 1200, long: Int = 3000) -> [Range<Int>] {
        let spans = details.flatMap(\.spans).sorted { $0.from < $1.from }
        var chunks: [Range<Int>] = []
        var start = 0
        var next = 0
        var reach = 0
        for end in stride(from: 1, to: source.count, by: 1) {
            while next < spans.count, spans[next].from < end {
                reach = max(reach, spans[next].to)
                next += 1
            }
            let size = end - start
            guard size >= short, reach <= end else { continue }
            if source.isLineEnd(at: end - 1) || (size >= long && source.isSpace(at: end - 1)) {
                chunks.append(start..<end)
                start = end
            }
        }
        if start < source.count { chunks.append(start..<source.count) }
        return chunks
    }

    static func pieces(_ pieces: [CleanPiece], in chunk: Range<Int>) -> [CleanPiece] {
        pieces.compactMap { piece in
            let from = max(piece.from, chunk.lowerBound)
            let to = min(piece.to, chunk.upperBound)
            return from < to ? CleanPiece(from: from, to: to, hidden: piece.hidden) : nil
        }
    }

    private struct Mark {
        let span: CleanSpan
        let n: Int
    }

    /// The pieces as they are drawn: stand-ins, details in the open, and single words to tap.
    static func runs(
        _ pieces: [CleanPiece], of source: CleanSource, details: [CleanDetail], letters: String
    ) -> [CleanRun] {
        // A private sentence holds other details, which are drawn and tapped one by one. The
        // sentence itself has its row in the list.
        var marks: [Mark] = []
        for detail in details where detail.kind != .sensitive {
            marks += detail.spans.map { Mark(span: $0, n: detail.n) }
        }
        marks.sort { $0.span.from < $1.span.from }
        var runs: [CleanRun] = []
        for piece in pieces {
            if let detail = piece.hidden {
                runs.append(CleanRun(text: standIn(detail, letters: letters), kind: .standIn(n: detail.n)))
                continue
            }
            var at = piece.from
            for mark in marks where mark.span.from >= at && mark.span.to <= piece.to {
                runs += words(from: at, to: mark.span.from, of: source)
                runs.append(CleanRun(text: source.slice(mark.span.from, mark.span.to), kind: .shown(n: mark.n)))
                at = mark.span.to
            }
            runs += words(from: at, to: piece.to, of: source)
        }
        return runs
    }

    private static func words(from: Int, to: Int, of source: CleanSource) -> [CleanRun] {
        var runs: [CleanRun] = []
        var at = from
        while at < to {
            let isSpace = source.isSpace(at: at)
            var end = at + 1
            while end < to, source.isSpace(at: end) == isSpace { end += 1 }
            let text = source.slice(at, end)
            // The end of a word that a detail is part of, as in "Ada's", is no word of its own.
            let joinsBefore = at == from && at > 0 && !source.isSpace(at: at - 1)
            let joinsAfter = end == to && end < source.count && !source.isSpace(at: end)
            if !isSpace, !joinsBefore, !joinsAfter, let word = core(of: text) {
                runs.append(CleanRun(text: text, kind: .word(from: at + word.lowerBound, to: at + word.upperBound)))
            } else {
                runs.append(CleanRun(text: text, kind: .plain))
            }
            at = end
        }
        return runs
    }

    /// The word without the marks around it, in UTF-16 units. Nil when it is only marks, or longer
    /// than a word the Mac takes.
    private static func core(of text: String) -> Range<Int>? {
        let characters = Array(text)
        guard let first = characters.firstIndex(where: { $0.isLetter || $0.isNumber }),
              let last = characters.lastIndex(where: { $0.isLetter || $0.isNumber }),
              last - first < 200
        else { return nil }
        let lower = characters[..<first].reduce(0) { $0 + $1.utf16.count }
        let length = characters[first...last].reduce(0) { $0 + $1.utf16.count }
        return lower..<(lower + length)
    }

    // MARK: Taps

    /// The address behind a word in the drawn text. It holds offsets or a number and nothing from
    /// the text, and only the card itself ever opens it.
    static func address(of kind: CleanRun.Kind) -> URL? {
        switch kind {
        case .plain, .standIn(n: 0): nil
        case .word(let from, let to): URL(string: "cleantap:word/\(from)/\(to)")
        case .shown(let n), .standIn(let n): URL(string: "cleantap:detail/\(n)")
        }
    }

    enum Tap: Equatable { case word(from: Int, to: Int), detail(n: Int) }

    static func tap(_ address: URL) -> Tap? {
        let text = address.absoluteString
        guard text.hasPrefix("cleantap:") else { return nil }
        let parts = text.dropFirst("cleantap:".count).split(separator: "/")
        let numbers = parts.dropFirst().compactMap { Int($0) }
        if parts.first == "word", numbers.count == 2 { return .word(from: numbers[0], to: numbers[1]) }
        if parts.first == "detail", numbers.count == 1 { return .detail(n: numbers[0]) }
        return nil
    }

    // MARK: Words on the card

    static let stops: [String] = ["numbers", "private matters", "contacts", "amounts", "people", "places, dates"]

    /// What is hidden at a place on the dial, in words.
    static func hidden(at dial: Double) -> String {
        let count = min(max(Int((dial / 100).rounded()), 0), stops.count)
        if count == 0 { return "Passwords only" }
        return "Passwords, " + stops.prefix(count).joined(separator: ", ")
    }

    static func count(_ hidden: Int) -> String { hidden == 1 ? "1 detail hidden" : "\(hidden) details hidden" }

    static func why(_ reason: String?) -> String {
        switch reason {
        case "link": "left as it is. A real detail in a link would go to that site."
        case "gone": "can't come back. Its text was deleted."
        case "figure": "was not in what you shared, so check it."
        case "other": "belongs to another text you saved."
        default: "is not one of yours. The other AI may have made it up."
        }
    }

    /// "Ada Moreau, slip 22 and more", to name a saved text by what is in it. The Mac can't say what
    /// that is while its keychain is locked.
    static func name(_ preview: [String], count: Int) -> String {
        let shown = preview.filter { !$0.isEmpty }.map(ApprovalText.line)
        guard !shown.isEmpty else {
            return count == 0 ? "A saved text" : count == 1 ? "1 detail" : "\(count) details"
        }
        return shown.joined(separator: ", ") + (count > shown.count ? " and more" : "")
    }
}
