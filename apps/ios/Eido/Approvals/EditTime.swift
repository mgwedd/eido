import Foundation

/// Dates and times as the edit form holds them: "2026-11-01T09:30" on the owner's clock, and
/// "2026-11-01" for a day. The zone is always passed in, so nothing here reads the phone's own.
enum EditTime {
    static func calendar(_ zone: TimeZone) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }

    /// The date and time on the clock in `zone`.
    static func local(_ date: Date, in zone: TimeZone) -> String {
        let parts = calendar(zone).dateComponents([.year, .month, .day, .hour, .minute], from: date)
        let day = "\(pad(parts.year ?? 0, 4))-\(pad(parts.month ?? 0))-\(pad(parts.day ?? 0))"
        return "\(day)T\(pad(parts.hour ?? 0)):\(pad(parts.minute ?? 0))"
    }

    static func date(local: String, in zone: TimeZone) -> Date? {
        guard let parts = components(local) else { return nil }
        return calendar(zone).date(from: parts)
    }

    /// A local date and time as RFC 3339, with the offset `zone` has on that date. Text that is not
    /// a local date and time comes back as it is, so the gate refuses it and no time is invented.
    static func stamp(local: String, in zone: TimeZone) -> String {
        guard let moment = date(local: local, in: zone) else { return local }
        let offset = zone.secondsFromGMT(for: moment) / 60
        let ahead = abs(offset)
        return "\(Self.local(moment, in: zone)):00\(offset < 0 ? "-" : "+")\(pad(ahead / 60)):\(pad(ahead % 60))"
    }

    /// True for a real calendar day written as yyyy-mm-dd.
    static func isDay(_ text: String) -> Bool { shift(text, by: 0) == text }

    /// Midnight of a day in `zone`, for a date picker that shows that zone.
    static func date(day: String, in zone: TimeZone) -> Date? { date(local: "\(day)T00:00", in: zone) }

    static func day(_ date: Date, in zone: TimeZone) -> String { String(local(date, in: zone).prefix(10)) }

    /// The day `days` after `day`. Text that is not a day comes back as it is.
    static func day(_ day: String, adding days: Int) -> String { shift(day, by: days) ?? day }

    /// Counted in UTC, where every day has 24 hours.
    private static func shift(_ day: String, by days: Int) -> String? {
        guard let start = date(day: day, in: .gmt),
              let moved = calendar(.gmt).date(byAdding: .day, value: days, to: start)
        else { return nil }
        return Self.day(moved, in: .gmt)
    }

    private static func components(_ local: String) -> DateComponents? {
        let text = Array(local.utf8)
        guard text.count == 16, text[4] == UInt8(ascii: "-"), text[7] == UInt8(ascii: "-"),
              text[10] == UInt8(ascii: "T"), text[13] == UInt8(ascii: ":"),
              let year = number(text[0..<4]), let month = number(text[5..<7]), let day = number(text[8..<10]),
              let hour = number(text[11..<13]), let minute = number(text[14..<16])
        else { return nil }
        return DateComponents(year: year, month: month, day: day, hour: hour, minute: minute)
    }

    private static func number(_ digits: ArraySlice<UInt8>) -> Int? {
        guard digits.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }) else { return nil }
        return Int(String(decoding: digits, as: UTF8.self))
    }

    private static func pad(_ value: Int, _ width: Int = 2) -> String {
        let text = String(value)
        return String(repeating: "0", count: max(0, width - text.count)) + text
    }
}
