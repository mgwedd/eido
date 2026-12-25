import Foundation

/// The clock, time zone and language an approval is written out with.
struct ApprovalClock: Equatable, Sendable {
    var now: Date
    var timeZone: TimeZone
    var locale: Locale

    static var device: ApprovalClock { ApprovalClock(now: Date(), timeZone: .current, locale: .current) }

    var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        calendar.locale = locale
        return calendar
    }

    /// "2027-01-07": the calendar day a moment falls on here, as core and Things write one.
    func dayKey(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// "Thu, Jan 7, 2027"
    func day(_ date: Date) -> String {
        date.formatted(style.weekday(.abbreviated).month(.abbreviated).day().year())
    }

    /// "Thu, Jan 7", or "Thu, Jan 7, 2027" where the year has to be said.
    func shortDay(_ date: Date, withYear: Bool) -> String {
        withYear ? day(date) : date.formatted(style.weekday(.abbreviated).month(.abbreviated).day())
    }

    /// "10:00 AM"
    func time(_ date: Date) -> String { date.formatted(style.hour().minute()) }

    /// "10:00 AM EST"
    func zonedTime(_ date: Date) -> String {
        "\(time(date)) \(timeZone.abbreviation(for: date) ?? timeZone.identifier)"
    }

    /// "Thu, Jan 7, 2027, 10:00 AM EST"
    func moment(_ date: Date) -> String { "\(day(date)), \(zonedTime(date))" }

    /// "Thu, Jan 7, 2027, 10:00 AM to 11:00 AM EST", with both days where they differ.
    func span(_ from: Date, _ to: Date) -> String {
        dayKey(from) == dayKey(to)
            ? "\(day(from)), \(time(from)) to \(zonedTime(to))" : "\(moment(from)) to \(moment(to))"
    }

    /// "Fri, Jan 8, 2027 to Sat, Jan 9, 2027, all day"
    static func allDay(_ first: String, _ last: String) -> String {
        first == last ? "\(first), all day" : "\(first) to \(last), all day"
    }

    private var style: Date.FormatStyle {
        Date.FormatStyle(locale: locale, calendar: calendar, timeZone: timeZone)
    }

    /// The same clock in UTC, for a date that belongs to no time zone.
    private var utc: ApprovalClock {
        ApprovalClock(now: now, timeZone: TimeZone(secondsFromGMT: 0) ?? timeZone, locale: locale)
    }

    /// The start of a day written as "2027-01-07", in UTC, or nil when it is not one.
    static func plainDay(_ text: String) -> Date? {
        guard text.wholeMatch(of: #/[0-9]{4}-[0-9]{2}-[0-9]{2}/#) != nil else { return nil }
        return ISODate.parse("\(text)T00:00:00Z")
    }

    /// A day written as "2027-01-07", in words, `offset` days later.
    func plainDay(_ text: String, offset: Int = 0) -> String? {
        guard let start = Self.plainDay(text),
              let day = utc.calendar.date(byAdding: .day, value: offset, to: start) else { return nil }
        return utc.day(day)
    }
}

/// How the text of a proposal is put on screen: always as it is, never as markup.
///
/// What a screen would not show, or would put out of sight, is written out instead: "[U+202E]",
/// "[9 empty lines]", "[24 spaces]". What is drawn is all there is, and it looks the way it reads.
/// The rule is the one the gate holds an assistant's email to (`assistant/email.ts`).
///
/// A text can be made to be slow: to Swift, a letter with a hundred thousand marks on it is one
/// character, and comparing or cutting by characters goes over all of it each time. So everything here
/// goes over the scalars once, and what comes out has no character of more than `mostInOne`.
enum ApprovalText {
    /// A text of any length, such as a body or a note, with its own lines.
    static func visible(_ text: String) -> String { written(text, isLine: false) }

    /// A value that is one line, such as an address or a title. A line break or a tab in it is
    /// written out, so it can't pass for a line of eido's own.
    static func line(_ text: String) -> String { written(text, isLine: true) }

    private static let lineBreak: Unicode.Scalar = "\n"
    private static let carriageReturn: Unicode.Scalar = "\r"
    /// As many line breaks, or more than this many spaces, push what follows out of sight.
    private static let mostBreaks = 6
    private static let mostSpaces = 20
    /// More marks than this on one character draw over the text around it.
    private static let mostMarks = 3
    /// No emoji has more pictures joined into one.
    private static let mostPictures = 4
    /// No script and no emoji needs more scalars than this for one character. A longer one is drawn as wide
    /// as they are and has no place to break, so it would run off the screen.
    private static let mostInOne = 12

    private static func written(_ text: String, isLine: Bool) -> String {
        let scalars = Self.scalars(of: text)
        var out: [Unicode.Scalar] = []
        var marks = 0
        var index = 0
        while index < scalars.count {
            let scalar = scalars[index]
            var end = index + 1
            if let emoji = emojiEnd(scalars, index) {
                end = emoji
                marks = 0
                out.append(contentsOf: scalars[index..<end])
            } else if isBlank(scalar, isLine: isLine) {
                while end < scalars.count, isBlank(scalars[end], isLine: isLine) { end += 1 }
                marks = 0
                let run = blank(scalars[index..<end], isFirst: index == 0, isLast: end == scalars.count)
                out.append(contentsOf: run.unicodeScalars)
            } else {
                marks = isMark(scalar) ? marks + 1 : 0
                if marks > mostMarks || isUnseen(scalar) {
                    out.append(contentsOf: code(scalar))
                } else {
                    out.append(scalar)
                }
            }
            index = end
        }
        return bounded(string(out))
    }

    /// The scalars of a text, with a line break of two of them as one.
    private static func scalars(of text: String) -> [Unicode.Scalar] {
        var out: [Unicode.Scalar] = []
        for scalar in text.unicodeScalars {
            if scalar == lineBreak, out.last == carriageReturn { out.removeLast() }
            out.append(scalar)
        }
        return out
    }

    /// "[U+202E]"
    private static func code(_ scalar: Unicode.Scalar) -> String.UnicodeScalarView {
        let digits = String(scalar.value, radix: 16, uppercase: true)
        return "[U+\(String(repeating: "0", count: max(0, 4 - digits.utf8.count)))\(digits)]".unicodeScalars
    }

    /// The text with what is past `mostInOne` in a character written out.
    private static func bounded(_ text: String) -> String {
        guard !fitsBox(text) else { return text }
        var out: [Unicode.Scalar] = []
        for character in text {
            let scalars = character.unicodeScalars
            out.append(contentsOf: scalars.prefix(mostInOne))
            for scalar in scalars.dropFirst(mostInOne) { out.append(contentsOf: code(scalar)) }
        }
        return string(out)
    }

    /// The scalars as one text. They are gathered in an array first: each run added to a text copies
    /// all of the text so far, and a long one can hold hundreds of thousands of runs.
    private static func string(_ scalars: [Unicode.Scalar]) -> String { String(String.UnicodeScalarView(scalars)) }

    // MARK: Text in a box, which can't write it out

    /// Whether a box can hold the text. It draws every character as it is, and one that is made of
    /// thousands of scalars would hold up the whole form.
    static func fitsBox(_ text: String) -> Bool { text.allSatisfy { $0.unicodeScalars.count <= mostInOne } }

    /// The text without what a person can't see in it.
    static func withoutUnseen(_ text: String) -> String { string(seen(scalars(of: text))) }

    /// The lines that hold something a person can't see, with it written out. Nil when none does.
    static func unseenLines(_ text: String) -> String? {
        let found = scalars(of: text).split(separator: lineBreak).map { Array($0) }.filter { seen($0) != $0 }
        return found.isEmpty ? nil : found.map { visible(string($0)) }.joined(separator: "\n")
    }

    /// What a person can see of it. Of the marks on one character only the first few are: more of them
    /// draw over the text around it.
    private static func seen(_ scalars: [Unicode.Scalar]) -> [Unicode.Scalar] {
        var out: [Unicode.Scalar] = []
        var marks = 0
        var index = 0
        while index < scalars.count {
            let scalar = scalars[index]
            var end = index + 1
            if let emoji = emojiEnd(scalars, index) {
                end = emoji
                marks = 0
                out.append(contentsOf: scalars[index..<end])
            } else if isMark(scalar), !isUnseen(scalar) {
                marks += 1
                if marks <= mostMarks { out.append(scalar) }
            } else if [0x2028, 0x2029].contains(scalar.value) {
                marks = 0
                out.append(lineBreak)
            } else if isBlank(scalar, isLine: false) || !isUnseen(scalar) {
                marks = 0
                out.append(scalar)
            } else if joinsLetters(scalar, after: out.last) {
                // Nor do marks start again after a joiner, which stands on the same character.
                out.append(scalar)
            }
            index = end
        }
        return out
    }

    /// Persian, Hindi and other scripts past Latin, Greek and Cyrillic are spelled with joiners.
    private static func joinsLetters(_ scalar: Unicode.Scalar, after before: Unicode.Scalar?) -> Bool {
        guard [0x200C, 0x200D].contains(scalar.value), let before else { return false }
        return before.value >= 0x590 && !(0x1D00...0x1FFF).contains(before.value)
            && (before.properties.isAlphabetic || isMark(before))
    }

    // MARK: Emoji

    /// Where the emoji that starts at `index` ends, or nil when none does. Only inside one may a
    /// joiner stand between two pictures, and one mark for the coloured form after a picture.
    private static func emojiEnd(_ scalars: [Unicode.Scalar], _ index: Int) -> Int? {
        func value(_ place: Int) -> UInt32 { place < scalars.count ? scalars[place].value : 0 }
        if isKeycap(scalars[index].value), value(index + 1) == 0xFE0F, value(index + 2) == 0x20E3 { return index + 3 }
        guard isPicture(scalars[index]) else { return nil }
        var end = index + 1
        var pictures = 1
        while true {
            if value(end) == 0xFE0F || isSkinTone(value(end)) { end += 1 }
            guard pictures < mostPictures, value(end) == 0x200D, end + 1 < scalars.count, isPicture(scalars[end + 1])
            else { return end }
            pictures += 1
            end += 2
        }
    }

    /// The digits, # and *, which are emoji only as keycaps.
    private static func isKeycap(_ value: UInt32) -> Bool {
        switch value {
        case 0x23, 0x2A, 0x30...0x39: true
        default: false
        }
    }

    private static func isSkinTone(_ value: UInt32) -> Bool { (0x1F3FB...0x1F3FF).contains(value) }

    /// Extended_Pictographic, which Swift has no property for: every emoji but the keycaps, the skin
    /// tones and the letters that flags are made of.
    private static func isPicture(_ scalar: Unicode.Scalar) -> Bool {
        let value = scalar.value
        return value > 0x7F && scalar.properties.isEmoji && !isSkinTone(value) && !(0x1F1E6...0x1F1FF).contains(value)
    }

    // MARK: What a screen does not show

    private static func isUnseen(_ scalar: Unicode.Scalar) -> Bool {
        if (0x20...0x7E).contains(scalar.value) { return false }
        // The empty braille cell is drawn as nothing.
        if scalar.value == 0x2800 || scalar.properties.isDefaultIgnorableCodePoint { return true }
        switch scalar.properties.generalCategory {
        case .control, .format, .privateUse, .surrogate, .lineSeparator, .paragraphSeparator: return true
        default: return false
        }
    }

    private static func isMark(_ scalar: Unicode.Scalar) -> Bool {
        guard scalar.value >= 0x300 else { return false }
        switch scalar.properties.generalCategory {
        case .nonspacingMark, .spacingMark, .enclosingMark: return true
        default: return false
        }
    }

    // MARK: Blank space

    private static func isBlank(_ scalar: Unicode.Scalar, isLine: Bool) -> Bool {
        switch scalar.value {
        case 0x20: true
        case 0x09, 0x0A: !isLine
        case ..<0x80: false
        default: scalar.properties.generalCategory == .spaceSeparator
        }
    }

    /// A run of blank space as it is, or in words when it would push what follows out of sight.
    private static func blank(_ run: ArraySlice<Unicode.Scalar>, isFirst: Bool, isLast: Bool) -> String {
        let breaks = run.reduce(0) { count, scalar in scalar == lineBreak ? count + 1 : count }
        guard breaks >= mostBreaks, let first = run.firstIndex(of: lineBreak), let last = run.lastIndex(of: lineBreak)
        else {
            return run.split(separator: lineBreak, omittingEmptySubsequences: false).map(spaces).joined(separator: "\n")
        }
        // At either end of the text there is one more, with no words beside the break.
        let empty = breaks - 1 + (isFirst ? 1 : 0) + (isLast ? 1 : 0)
        let before = isFirst ? "" : spaces(run[..<first]) + "\n"
        let after = isLast ? "" : "\n" + spaces(run[(last + 1)...])
        return "\(before)[\(empty) empty lines]\(after)"
    }

    private static func spaces(_ run: ArraySlice<Unicode.Scalar>) -> String {
        guard run.count <= mostSpaces else { return "[\(run.count) spaces]" }
        return string(Array(run))
    }

    // MARK: Values

    /// Any value of a payload in plain words, or nil when it can't be shown exactly. Only a text of
    /// any length keeps its own lines.
    static func plain(_ value: JSONValue, isLong: Bool = false) -> String? {
        switch value {
        case .null: return "None"
        case .bool(let flag): return flag ? "Yes" : "No"
        case .string(let text): return text.isEmpty ? "Empty" : isLong ? visible(text) : line(text)
        case .number(let number):
            if number.rounded() != number { return "\(number)" }
            // Past this a double no longer holds every whole number, so it could show another one.
            guard abs(number) < 9_007_199_254_740_992 else { return nil }
            return String(Int64(number))
        case .array(let items):
            guard !items.isEmpty else { return "None" }
            return all(items.map { plain($0) })?.joined(separator: ", ")
        case .object(let members):
            guard !members.isEmpty else { return "None" }
            let parts = members.keys.sorted().map { key -> String? in
                guard let member = members[key], let text = plain(member) else { return nil }
                return "\(line(key)): \(text)"
            }
            return all(parts)?.joined(separator: "; ")
        }
    }

    /// The parts, or nil when one is missing.
    private static func all(_ parts: [String?]) -> [String]? {
        let found = parts.compactMap { $0 }
        return found.count == parts.count ? found : nil
    }

    // MARK: Long texts

    /// The start of a long text, and how much of it that leaves.
    struct Excerpt: Equatable, Sendable {
        let start: String
        /// The characters not shown, counted as they are drawn. Words would not say how long the rest
        /// is: a link is one, and some languages write none.
        let left: Int
    }

    /// A word cut in two loses its start only when that is no longer than this. Past it, dropping it
    /// would leave no sign of the long thing that comes next.
    private static let longestDrop = 30

    /// The start of a long text, or nil when the text is short enough to show whole.
    static func excerpt(_ text: String, characters: Int = 420, lines: Int = 12) -> Excerpt? {
        let all = text.unicodeScalars.split(separator: lineBreak, omittingEmptySubsequences: false)
        let count = text.unicodeScalars.count
        guard count > characters * 3 / 2 || all.count > lines + 4 else { return nil }
        var start = all.prefix(lines).map { String($0) }.joined(separator: "\n")
        if start.unicodeScalars.count > characters {
            start = String(start[..<end(of: start[...], within: characters)])
            if let space = start.lastIndex(where: \.isWhitespace),
               start[space...].unicodeScalars.count <= longestDrop + 1 {
                start = String(start[..<space])
            }
        }
        start = start.trimmingCharacters(in: .whitespacesAndNewlines)
        return Excerpt(start: start + "\u{2026}", left: count - start.unicodeScalars.count)
    }

    /// How far `text` goes in `size` scalars. It parts a character only when that alone is longer: one
    /// can be made of any number of scalars and be drawn as wide as they are, so they are what is counted.
    private static func end(of text: Substring, within size: Int) -> Substring.Index {
        // One scalar more than fits is enough to see where the last character ends.
        let near = Substring(text.unicodeScalars.prefix(size + 1))
        var end = near.startIndex
        var left = size
        while end < near.endIndex {
            let next = near.index(after: end)
            left -= near.unicodeScalars.distance(from: end, to: next)
            guard left >= 0 else { break }
            end = next
        }
        guard end == near.startIndex else { return end }
        return near.unicodeScalars.index(end, offsetBy: size, limitedBy: near.endIndex) ?? near.endIndex
    }

    /// A long text in pieces small enough to draw one at a time, cut between lines. Only a single
    /// line that is longer than a piece is cut inside it.
    static func pieces(_ text: String, characters: Int = 1500) -> [String] {
        var pieces: [String] = []
        var current: [Substring] = []
        var size = 0
        func close() {
            if !current.isEmpty { pieces.append(current.joined(separator: "\n")) }
            current = []
            size = 0
        }
        for line in text.unicodeScalars.split(separator: lineBreak, omittingEmptySubsequences: false) {
            var rest = Substring(line)
            var left = line.count
            if size + left > characters { close() }
            while left > characters {
                let cut = end(of: rest, within: characters)
                pieces.append(String(rest[..<cut]))
                left -= rest.unicodeScalars.distance(from: rest.startIndex, to: cut)
                rest = rest[cut...]
            }
            current.append(rest)
            size += left + 1
        }
        close()
        return pieces
    }
}
