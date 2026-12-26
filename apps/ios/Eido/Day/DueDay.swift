import Foundation

/// A calendar day as core writes it, such as "2026-10-18": no time and no time zone. Days are
/// counted on the calendar, so a clock change never makes one longer.
struct DueDay: Hashable, Comparable, Sendable {
    /// The day's first instant in UTC, which stands for the day itself.
    let start: Date

    /// Nil for anything but a real day written as year, month and day.
    init?(_ text: String) {
        let parts = text.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3, parts.map(\.count) == [4, 2, 2],
              parts.allSatisfy({ part in part.allSatisfy { $0.isASCII && $0.isNumber } }),
              let year = Int(parts[0]), let month = Int(parts[1]), let day = Int(parts[2])
        else { return nil }
        self.init(DateComponents(year: year, month: month, day: day))
    }

    /// The day it is in `zone` at `instant`. Nil only for an instant no calendar has a day for.
    init?(_ instant: Date, in zone: TimeZone) {
        self.init(Self.calendar(zone).dateComponents([.year, .month, .day], from: instant))
    }

    private init?(_ parts: DateComponents) {
        let calendar = Self.calendar(.gmt)
        guard let start = calendar.date(from: parts) else { return nil }
        // The calendar rolls February 30 over into March; that is not the day that was written.
        let back = calendar.dateComponents([.year, .month, .day], from: start)
        guard back.year == parts.year, back.month == parts.month, back.day == parts.day else { return nil }
        self.start = start
    }

    static func < (first: DueDay, second: DueDay) -> Bool { first.start < second.start }

    /// Whole days from this day to `other`, below zero when `other` is earlier.
    func days(to other: DueDay) -> Int {
        Int((other.start.timeIntervalSince(start) / 86_400).rounded())
    }

    func adding(days: Int) -> DueDay { DueDay(start: start.addingTimeInterval(Double(days) * 86_400)) }

    /// When the day begins and ends in `zone`: 23 or 25 hours when the clocks change.
    func interval(in zone: TimeZone) -> DateInterval? {
        let day = Self.calendar(.gmt).dateComponents([.year, .month, .day], from: start)
        let calendar = Self.calendar(zone)
        guard let noon = calendar.date(from: DateComponents(
            year: day.year, month: day.month, day: day.day, hour: 12))
        else { return nil }
        return calendar.dateInterval(of: .day, for: noon)
    }

    /// "Dec 29", with the year when it is not the one of `today`.
    func text(today: DueDay, locale: Locale = .current) -> String {
        let calendar = Self.calendar(.gmt)
        let style = Date.FormatStyle(locale: locale, timeZone: .gmt).month(.abbreviated).day()
        let sameYear = calendar.component(.year, from: start) == calendar.component(.year, from: today.start)
        return start.formatted(sameYear ? style : style.year())
    }

    /// "Thursday, December 24".
    func title(locale: Locale = .current) -> String {
        start.formatted(Date.FormatStyle(locale: locale, timeZone: .gmt).weekday(.wide).month(.wide).day())
    }

    private init(start: Date) { self.start = start }

    private static func calendar(_ zone: TimeZone) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }
}

enum DueMoney {
    /// "$186.00" from whole cents. The amount is decimal from start to end, so no cent is lost. What a
    /// document names that is no currency code is written after the number.
    static func text(cents: Int, currency: String, locale: Locale = .current) -> String {
        let amount = Decimal(cents) / Decimal(100)
        guard LibraryMoney.isCode(currency) else {
            let number = amount.formatted(Decimal.FormatStyle(locale: locale).precision(.fractionLength(2)))
            return "\(number) \(ApprovalText.line(currency))"
        }
        return amount.formatted(
            Decimal.FormatStyle.Currency(code: currency, locale: locale).precision(.fractionLength(2)))
    }
}
