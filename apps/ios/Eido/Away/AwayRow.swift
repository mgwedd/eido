import SwiftUI

/// One thing of the copy in a list.
struct AwayRow: View {
    let row: PocketRow
    /// The list has a heading for each day, or is about one.
    var showsDay = true
    let open: (AwayThing) -> Void

    var body: some View {
        let words = AwayRowWords(row, showsDay: showsDay)
        ThingRow(
            title: words.title, detail: words.detail, opens: true, action: { open(AwayThing(row)) },
            leading: { AwaySymbol(name: PocketWords.symbol(row.area)) },
            trailing: {
                if let amount = words.amount {
                    Text(verbatim: amount.shown)
                        .monospacedDigit()
                        .foregroundStyle(Palette.ink)
                        .accessibilityLabel(amount.spoken)
                }
            })
    }
}

/// What a row says of a thing. Its words are someone else's, so each goes through `ApprovalText`.
struct AwayRowWords: Equatable, Sendable {
    struct Amount: Equatable, Sendable {
        let shown: String
        let spoken: String
    }

    let title: String
    let detail: String?
    var amount: Amount?

    init(
        _ row: PocketRow, showsDay: Bool = true, now: Date = Date(), calendar: Calendar = .current,
        locale: Locale = .current
    ) {
        let name = row.title.map(ApprovalText.line)
        let who = row.who.map(ApprovalText.line)
        let day = showsDay ? Self.day(row, now: now, calendar: calendar, locale: locale) : nil
        func joined(_ parts: [String?]) -> String? {
            let said = parts.compactMap { $0 }.filter { !$0.isEmpty }
            return said.isEmpty ? nil : said.joined(separator: " \u{00B7} ")
        }
        switch row.area {
        case .email:
            let isMine = row.facts["fromMe"]?.bool == true
            title = name ?? (row.shown == .who ? "An email" : "No subject")
            detail = joined([isMine ? "You" : who, day])
        case .texts:
            title = who ?? "Someone"
            detail = joined([row.opening.map { PocketText.flat($0, most: 90, dropsTimes: true) }, day])
        case .calendar:
            title = name ?? "An event"
            detail = joined([day, Self.times(row, calendar: calendar, locale: locale)])
        case .todos:
            title = name ?? "A to-do"
            let due = row.due.map { "Due \(Self.label($0, now: now, calendar: calendar, locale: locale))" }
            detail = joined([row.isOpen ? due : "Done"])
        case .money:
            title = who ?? name ?? "A payment"
            detail = joined([who == nil ? nil : name, day])
            amount = Self.amount(row, locale: locale)
        default:
            title = name ?? who ?? "Untitled"
            detail = joined([row.facts["type"]?.string.map(ApprovalText.line), day])
        }
    }

    /// "Today", "Yesterday", "Dec 5", with the year when it is another one.
    static func label(_ date: Date, now: Date, calendar: Calendar, locale: Locale) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "today" }
        for (offset, name) in [(-1, "yesterday"), (1, "tomorrow")] {
            if let other = calendar.date(byAdding: .day, value: offset, to: now), calendar.isDate(date, inSameDayAs: other) {
                return name
            }
        }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).month(.abbreviated).day()
        let isThisYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return date.formatted(isThisYear ? style : style.year())
    }

    /// The same at the start of a line.
    static func day(
        _ row: PocketRow, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current
    ) -> String? {
        guard let date = row.date else { return nil }
        let words = label(date, now: now, calendar: calendar, locale: locale)
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// "10:00 AM to 11:00 AM", or that it lasts all day.
    static func times(_ row: PocketRow, calendar: Calendar = .current, locale: Locale = .current) -> String? {
        if row.isAllDay { return "All day" }
        guard let start = row.date else { return nil }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).hour().minute()
        guard let end = row.ends, end > start else { return start.formatted(style) }
        // One that ends on another day says only when it starts. The page has the rest.
        guard calendar.isDate(end, inSameDayAs: start) else { return "From \(start.formatted(style))" }
        return "\(start.formatted(style)) to \(end.formatted(style))"
    }

    static func amount(_ row: PocketRow, locale: Locale = .current) -> Amount? {
        guard let cents = row.facts["amountCents"]?.number, cents.magnitude < 9e15, let currency = row.facts["currency"]?.string
        else { return nil }
        return Amount(
            shown: LibraryMoney.signed(minor: Int(cents), currency: currency, locale: locale),
            spoken: LibraryMoney.spoken(minor: Int(cents), currency: currency, locale: locale))
    }
}

/// Texts of the copy where they stand in one line or in an excerpt.
enum PocketText {
    /// The lines of a longer text run on as one, and what nobody can see in it is left out.
    static func flat(_ text: String, most: Int = 240, dropsTimes: Bool = false) -> String {
        var text = text
        if dropsTimes {
            // A day of texts has a line for each, with its time in UTC in front.
            text = text.split(separator: "\n").map { line in
                line.wholeMatch(of: PocketTexts.line).map { String($0.2) + ": " + String($0.3) } ?? String(line)
            }.joined(separator: "  ")
        }
        let words = ApprovalText.withoutUnseen(text).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return words.count > most ? String(words.prefix(most)).trimmingCharacters(in: .whitespaces) + "\u{2026}" : words
    }

    /// An excerpt around what was found, with that in bold.
    static func excerpt(_ pieces: [PocketHit.Piece]) -> AttributedString {
        var result = AttributedString()
        for piece in pieces {
            // A piece starts or ends in the middle of a sentence, so its outer spaces count.
            let inner = flat(piece.text, most: .max)
            let first = piece.text.first?.isWhitespace == true && !inner.isEmpty ? " " : ""
            let last = piece.text.last?.isWhitespace == true ? " " : ""
            var part = AttributedString(first + inner + last)
            if piece.isMatch { part.inlinePresentationIntent = .stronglyEmphasized }
            result.append(part)
        }
        return result
    }
}

/// One day of a conversation, taken apart: core writes a line for each text, "14:05 Kai Mercer: Hello",
/// with the time in UTC.
struct PocketTexts: Equatable, Sendable {
    struct Line: Equatable, Identifiable, Sendable {
        let id: Int
        let time: Date?
        let who: String
        let text: String
        /// The owner wrote it.
        let isMine: Bool
    }

    let lines: [Line]

    nonisolated(unsafe) static let line = #/(?:(\d\d:\d\d) )?([^:]{1,120}): (.*)/#

    init(_ body: String, on day: Date?) {
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = .gmt
        lines = body.split(separator: "\n").enumerated().map { index, text in
            guard let found = text.wholeMatch(of: Self.line) else {
                return Line(id: index, time: nil, who: "", text: String(text), isMine: false)
            }
            let parts = (found.1 ?? "").split(separator: ":").compactMap { Int($0) }
            let time = day.flatMap { day in
                parts.count == 2 ? utc.date(bySettingHour: parts[0], minute: parts[1], second: 0, of: day) : nil
            }
            return Line(id: index, time: time, who: String(found.2), text: String(found.3), isMine: found.2 == "Me")
        }
    }
}
