import Foundation

/// A stretch of text that is the same on both sides, or that changed.
struct ComparedRun: Equatable, Sendable {
    let text: String
    let isChanged: Bool

    /// How it is put on screen and read aloud.
    var shown: String { ApprovalText.visible(text) }
}

/// One change, for saying it aloud. An empty side means something was added or taken out.
struct ComparedChange: Equatable, Sendable {
    let was: String
    let now: String
}

/// Two versions of a text, each cut into the runs that stayed and the ones that changed. The runs
/// of a side joined together are that side, character for character.
struct ComparedText: Equatable, Sendable {
    let was: [ComparedRun]
    let now: [ComparedRun]
    let changes: [ComparedChange]

    var isChanged: Bool { !changes.isEmpty }

    /// Marks all of it, for a text that shares too little with the other to compare word by word.
    static func whole(_ was: String, _ now: String) -> ComparedText {
        ComparedText(
            was: was.isEmpty ? [] : [ComparedRun(text: was, isChanged: true)],
            now: now.isEmpty ? [] : [ComparedRun(text: now, isChanged: true)],
            changes: [ComparedChange(was: was, now: now)])
    }
}

/// Finds the words that changed between two texts.
///
/// It compares bytes, not looks: two spellings that draw alike are still a change. The search stops
/// after `maxSteps` changed words, so a long text costs that many passes at most, never the square
/// of its length, and past it the text counts as changed altogether.
enum WordComparison {
    static let maxSteps = 1000

    static func compare(_ was: String, _ now: String) -> ComparedText {
        let left = words(was)
        let right = words(now)
        var numbers: [[UInt8]: Int] = [:]
        let a = number(left, in: &numbers)
        let b = number(right, in: &numbers)

        var head = 0
        while head < a.count, head < b.count, a[head] == b[head] { head += 1 }
        var tail = 0
        while tail < a.count - head, tail < b.count - head, a[a.count - 1 - tail] == b[b.count - 1 - tail] { tail += 1 }
        let middleA = Array(a[head..<(a.count - tail)])
        let middleB = Array(b[head..<(b.count - tail)])
        guard let pairs = matches(middleA, middleB) else { return .whole(was, now) }

        var spans: [Span] = []
        if head > 0 { spans.append(Span(a: 0..<head, b: 0..<head, isChanged: false)) }
        var x = head
        var y = head
        for pair in pairs {
            let (nextX, nextY) = (pair.a + head, pair.b + head)
            if nextX > x || nextY > y { spans.append(Span(a: x..<nextX, b: y..<nextY, isChanged: true)) }
            append(Span(a: nextX..<(nextX + 1), b: nextY..<(nextY + 1), isChanged: false), to: &spans)
            (x, y) = (nextX + 1, nextY + 1)
        }
        let (endX, endY) = (a.count - tail, b.count - tail)
        if endX > x || endY > y { spans.append(Span(a: x..<endX, b: y..<endY, isChanged: true)) }
        if tail > 0 { append(Span(a: endX..<a.count, b: endY..<b.count, isChanged: false), to: &spans) }

        let joined = join(spans, left)
        guard joined.contains(where: \.isChanged) else { return text(joined, left, right) }
        let kept = joined.filter { !$0.isChanged }.reduce(0) { $0 + letters(left[$1.a]) }
        guard kept * 4 >= max(letters(left[...]), letters(right[...])) else { return .whole(was, now) }
        return text(joined, left, right)
    }

    /// The same runs with the long stretches that did not change cut to their ends, so a change deep
    /// inside a long text is seen at once.
    static func abridged(_ runs: [ComparedRun], keeping keep: Int = 160) -> [ComparedRun] {
        runs.enumerated().map { index, run in
            let isLast = index == runs.count - 1
            guard !run.isChanged, run.text.count > keep * 3 else { return run }
            // The end that touches a change stays. A text with no change keeps its beginning.
            let start = index > 0 || isLast ? String(run.text.prefix(keep)) : ""
            let end = isLast ? "" : String(run.text.suffix(keep))
            return ComparedRun(text: start + " \u{2026} " + end, isChanged: false)
        }
    }

    // MARK: On screen

    /// The runs as they are put on screen, with what a person can't see written out.
    static func written(_ runs: [ComparedRun]) -> [ComparedRun] {
        runs.map { ComparedRun(text: $0.shown, isChanged: $0.isChanged) }
    }

    private static func joined(_ runs: [ComparedRun]) -> String { runs.map(\.text).joined() }

    /// What a card shows of written runs, or nil when all of them are short enough. Long stretches that
    /// did not change are cut to their ends first, and what is left as an approval cuts a long text.
    static func excerpt(_ runs: [ComparedRun]) -> [ComparedRun]? {
        guard ApprovalText.excerpt(joined(runs)) != nil else { return nil }
        let near = abridged(runs)
        let text = joined(near)
        guard let cut = ApprovalText.excerpt(text) else { return near }
        // The start of the cut text has no blank space before it, and one mark after it.
        let blank = text.unicodeScalars.prefix { $0.properties.isWhitespace }.count
        var walk = RunWalk(near)
        return walk.take(blank + cut.start.unicodeScalars.count - 1) + [ComparedRun(text: "\u{2026}", isChanged: false)]
    }

    /// Written runs in pieces small enough to draw one at a time, cut where an approval cuts a long text.
    static func pieces(_ runs: [ComparedRun]) -> [[ComparedRun]] {
        var walk = RunWalk(runs)
        return ApprovalText.pieces(joined(runs)).map { piece in
            let part = walk.take(piece.unicodeScalars.count)
            walk.passLineBreak()
            return part
        }
    }

    /// Goes along runs from their start to their end, once.
    private struct RunWalk {
        private var runs: ArraySlice<ComparedRun>
        /// What is left of the first of them.
        private var rest: Substring.UnicodeScalarView

        init(_ runs: [ComparedRun]) {
            self.runs = runs.filter { !$0.text.isEmpty }[...]
            rest = Self.scalars(self.runs.first)
        }

        private static func scalars(_ run: ComparedRun?) -> Substring.UnicodeScalarView {
            Substring(run?.text ?? "").unicodeScalars
        }

        mutating func take(_ size: Int) -> [ComparedRun] {
            var taken: [ComparedRun] = []
            var left = size
            while left > 0, let run = runs.first {
                let part = rest.prefix(left)
                taken.append(ComparedRun(text: String(part), isChanged: run.isChanged))
                let count = part.count
                left -= count
                pass(count)
            }
            return taken
        }

        mutating func passLineBreak() {
            if rest.first == "\n" { pass(1) }
        }

        private mutating func pass(_ count: Int) {
            rest = rest.dropFirst(count)
            guard rest.isEmpty else { return }
            runs = runs.dropFirst()
            rest = Self.scalars(runs.first)
        }
    }

    // MARK: Comparing

    private struct Span {
        var a: Range<Int>
        var b: Range<Int>
        let isChanged: Bool
    }

    /// Adds a span that stayed, joined to the one before it when that stayed too.
    private static func append(_ span: Span, to spans: inout [Span]) {
        if let last = spans.last, last.isChanged == span.isChanged {
            spans[spans.count - 1] = Span(
                a: last.a.lowerBound..<span.a.upperBound, b: last.b.lowerBound..<span.b.upperBound,
                isChanged: span.isChanged)
        } else {
            spans.append(span)
        }
    }

    /// Two changes with nothing but space between them are one change.
    private static func join(_ spans: [Span], _ left: [String]) -> [Span] {
        var joined: [Span] = []
        for (index, span) in spans.enumerated() {
            let isGap = !span.isChanged && index > 0 && index < spans.count - 1 && letters(left[span.a]) == 0
            append(isGap ? Span(a: span.a, b: span.b, isChanged: true) : span, to: &joined)
        }
        return joined
    }

    private static func text(_ spans: [Span], _ left: [String], _ right: [String]) -> ComparedText {
        var was: [ComparedRun] = []
        var now: [ComparedRun] = []
        var changes: [ComparedChange] = []
        for span in spans {
            let before = left[span.a].joined()
            let after = right[span.b].joined()
            if !before.isEmpty { was.append(ComparedRun(text: before, isChanged: span.isChanged)) }
            if !after.isEmpty { now.append(ComparedRun(text: after, isChanged: span.isChanged)) }
            if span.isChanged { changes.append(ComparedChange(was: before, now: after)) }
        }
        return ComparedText(was: was, now: now, changes: changes)
    }

    /// The text cut where words and the space between them meet. Joined, the parts are the text.
    private static func words(_ text: String) -> [String] {
        var parts: [String] = []
        var part = ""
        var wasSpace = false
        for character in text {
            if !part.isEmpty, character.isWhitespace != wasSpace {
                parts.append(part)
                part = ""
            }
            wasSpace = character.isWhitespace
            part.append(character)
        }
        if !part.isEmpty { parts.append(part) }
        return parts
    }

    /// The same number for the same bytes, so words are compared once and numbers after that.
    private static func number(_ words: [String], in numbers: inout [[UInt8]: Int]) -> [Int] {
        words.map { word in
            let bytes = Array(word.utf8)
            if let known = numbers[bytes] { return known }
            let fresh = numbers.count
            numbers[bytes] = fresh
            return fresh
        }
    }

    /// How many characters that are not space the words hold.
    private static func letters(_ words: ArraySlice<String>) -> Int {
        words.reduce(0) { $0 + ($1.first?.isWhitespace == false ? $1.count : 0) }
    }

    /// The pairs of equal words in the shortest edit between the two (Myers, 1986), in order. Nil
    /// when it takes more than `maxSteps` words added or taken out.
    private static func matches(_ a: [Int], _ b: [Int]) -> [(a: Int, b: Int)]? {
        let limit = min(a.count + b.count, maxSteps)
        let offset = limit + 1
        // For each diagonal `x - y`, how far along `a` the edits so far reach.
        var reach = [Int](repeating: 0, count: 2 * limit + 3)
        var steps: [[Int]] = []
        for step in 0...limit {
            steps.append(Array(reach[(offset - step - 1)...(offset + step + 1)]))
            for diagonal in stride(from: -step, through: step, by: 2) {
                let at = offset + diagonal
                let goesDown = diagonal == -step || (diagonal != step && reach[at - 1] < reach[at + 1])
                var x = goesDown ? reach[at + 1] : reach[at - 1] + 1
                var y = x - diagonal
                while x < a.count, y < b.count, a[x] == b[y] {
                    x += 1
                    y += 1
                }
                reach[at] = x
                if x >= a.count, y >= b.count { return walkBack(steps, a.count, b.count) }
            }
        }
        return nil
    }

    private static func walkBack(_ steps: [[Int]], _ endX: Int, _ endY: Int) -> [(a: Int, b: Int)] {
        var pairs: [(a: Int, b: Int)] = []
        var x = endX
        var y = endY
        for step in stride(from: steps.count - 1, through: 0, by: -1) {
            let reach = steps[step]
            let diagonal = x - y
            let at = diagonal + step + 1
            let wentDown = diagonal == -step || (diagonal != step && reach[at - 1] < reach[at + 1])
            let previous = wentDown ? diagonal + 1 : diagonal - 1
            let previousX = reach[previous + step + 1]
            let previousY = previousX - previous
            while x > previousX, y > previousY {
                x -= 1
                y -= 1
                pairs.append((a: x, b: y))
            }
            x = previousX
            y = previousY
        }
        return pairs.reversed()
    }
}
