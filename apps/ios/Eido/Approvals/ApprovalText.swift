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

    /// "10:00 AM"
    func time(_ date: Date) -> String { date.formatted(style.hour().minute()) }

    /// "10:00 AM EST"
    func zonedTime(_ date: Date) -> String {
        "\(time(date)) \(timeZone.abbreviation(for: date) ?? timeZone.identifier)"
    }

    /// "Thu, Jan 7, 2027, 10:00 AM EST"
    func moment(_ date: Date) -> String { "\(day(date)), \(zonedTime(date))" }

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
enum ApprovalText {
    /// Text with every character that would hide or reorder something written out, as "[U+202E]".
    /// What is left looks the way it reads.
    static func visible(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        for scalar in text.replacingOccurrences(of: "\r\n", with: "\n").unicodeScalars {
            if isHidden(scalar) {
                out.append(contentsOf: "[U+\(String(format: "%04X", scalar.value))]".unicodeScalars)
            } else {
                out.append(scalar)
            }
        }
        return String(out)
    }

    /// Control characters, invisible spaces, and marks that change the direction of what follows.
    /// The joiners inside emoji and some scripts are left alone.
    private static func isHidden(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09, 0x0A: false
        case 0x00..<0x20, 0x7F..<0xA0: true
        case 0xAD, 0x200B, 0x2028, 0x2029, 0x202A...0x202E, 0x2060...0x2064, 0x2066...0x206F, 0xFEFF: true
        case 0xE0000...0xE007F: true
        default: false
        }
    }

    /// Any value of a payload in plain words, or nil when it can't be shown exactly.
    static func plain(_ value: JSONValue) -> String? {
        switch value {
        case .null: return "None"
        case .bool(let flag): return flag ? "Yes" : "No"
        case .string(let text): return text.isEmpty ? "Empty" : visible(text)
        case .number(let number):
            if number.rounded() != number { return "\(number)" }
            // Past this a double no longer holds every whole number, so it could show another one.
            guard abs(number) < 9_007_199_254_740_992 else { return nil }
            return String(Int64(number))
        case .array(let items):
            guard !items.isEmpty else { return "None" }
            return all(items.map(plain))?.joined(separator: ", ")
        case .object(let members):
            guard !members.isEmpty else { return "None" }
            let parts = members.keys.sorted().map { key -> String? in
                guard let member = members[key], let text = plain(member) else { return nil }
                return "\(visible(key)): \(text)"
            }
            return all(parts)?.joined(separator: "; ")
        }
    }

    /// The parts, or nil when one is missing.
    private static func all(_ parts: [String?]) -> [String]? {
        let found = parts.compactMap { $0 }
        return found.count == parts.count ? found : nil
    }

    /// The start of a long text, or nil when the text is short enough to show whole.
    static func excerpt(_ text: String, characters: Int = 420, lines: Int = 12) -> String? {
        let all = text.split(separator: "\n", omittingEmptySubsequences: false)
        guard text.count > characters * 3 / 2 || all.count > lines + 4 else { return nil }
        var start = all.prefix(lines).joined(separator: "\n")
        if start.count > characters {
            start = String(start.prefix(characters))
            if let space = start.lastIndex(where: \.isWhitespace) { start = String(start[..<space]) }
        }
        return start.trimmingCharacters(in: .whitespacesAndNewlines) + "\u{2026}"
    }

    static func words(_ text: String) -> Int { text.split(whereSeparator: \.isWhitespace).count }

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
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if size + line.count > characters { close() }
            var rest = line
            while rest.count > characters {
                pieces.append(String(rest.prefix(characters)))
                rest = rest.dropFirst(characters)
            }
            current.append(rest)
            size += rest.count + 1
        }
        close()
        return pieces
    }
}
