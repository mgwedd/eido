import Foundation

/// The words for a routine (ADR 0028), the same as `packages/schemas/src/routines/words.ts`. The
/// routine is kept as the gate sent it, so that saving it loses nothing.
enum RoutineWords {
    private static let days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

    /// "When, step and step, then alert me, ends." Nil for a routine this app cannot read, which is
    /// then shown by its name alone.
    static func sentence(_ routine: JSONValue) -> String? {
        guard let when = routine["when"].flatMap(whenWords),
              let steps = routine["steps"]?.items, !steps.isEmpty,
              let alert = routine["alert"]?.bool,
              let ends = endsWords(routine["ends"])
        else { return nil }
        let said = steps.compactMap(stepWords)
        guard said.count == steps.count else { return nil }
        let tail = alert ? "alert me" : "show it quietly"
        return "\(capital(when)), \(list(said)), then \(tail), \(ends)."
    }

    /// "09:05" as "9:05 AM".
    static func time(_ time: String) -> String? {
        let parts = time.split(separator: ":")
        guard parts.count == 2, parts[1].count == 2, let hour = Int(parts[0]), (0..<24).contains(hour),
              Int(parts[1]) != nil
        else { return nil }
        return "\(hour % 12 == 0 ? 12 : hour % 12):\(parts[1]) \(hour < 12 ? "AM" : "PM")"
    }

    static func ordinal(_ number: Int) -> String {
        let teen = (11...13).contains(number % 100)
        let ends = ["th", "st", "nd", "rd"]
        let last = number % 10
        return "\(number)\(!teen && last < ends.count ? ends[last] : "th")"
    }

    static func when(_ when: JSONValue) -> String? { whenWords(when) }

    private static func whenWords(_ when: JSONValue) -> String? {
        switch when["type"]?.string {
        case "time":
            guard let at = when["time"]?.string.flatMap(time), let repeats = when["repeat"].flatMap(repeatWords)
            else { return nil }
            return "\(repeats) at \(at)"
        case "mail":
            guard let answers = when["answers"]?.bool else { return nil }
            guard let people = when["people"] else { return "when someone answers a mail of mine" }
            guard let name = people["name"]?.string else { return nil }
            return answers ? "when \(name) answers a mail of mine" : "when mail from \(name) arrives"
        case "bill":
            guard let before = whole(when["daysBefore"]), let at = when["time"]?.string.flatMap(time) else { return nil }
            if before == 0 { return "on the day a bill is due, at \(at)" }
            return "\(before) \(before == 1 ? "day" : "days") before a bill is due, at \(at)"
        default:
            return nil
        }
    }

    private static func repeatWords(_ value: JSONValue) -> String? {
        guard let step = whole(value["step"]) else { return nil }
        if value["every"]?.string == "month" {
            guard let day = whole(value["day"]) else { return nil }
            let named = day == 31 ? "the last day" : "the \(ordinal(day))"
            let each = step == 1
                ? "every month"
                : step == 12 ? "one month a year" : "every \(step == 2 ? "other" : ordinal(step)) month"
            return "on \(named) of \(each)"
        }
        guard value["every"]?.string == "week", let items = value["days"]?.items else { return nil }
        let numbers = items.compactMap(whole).sorted()
        guard numbers.count == items.count, numbers.allSatisfy({ (1...7).contains($0) }) else { return nil }
        let named: String? = numbers == [1, 2, 3, 4, 5, 6, 7]
            ? nil
            : numbers == [1, 2, 3, 4, 5] ? "weekdays" : list(numbers.map { "\(days[$0 - 1])s" })
        guard step != 1 else { return named.map { "on \($0)" } ?? "every day" }
        let week = "every \(step == 2 ? "other" : ordinal(step)) week"
        return named.map { "on \($0), \(week)" } ?? "every day of \(week)"
    }

    static func stepWords(_ step: JSONValue) -> String? {
        switch step["do"]?.string {
        case "brief": return "make my morning brief"
        case "ask": return step["question"]?.string.map { "look up \(quoted($0))" }
        case "write": return step["request"]?.string.map { "write what I asked for: \(quoted($0))" }
        case "email":
            guard let to = step["to"]?.strings, let first = to.first else { return nil }
            let others = to.count - 1 + (step["cc"]?.strings?.count ?? 0)
            return "prepare an email to \(first)\(others == 0 ? "" : " and \(others) more")"
        case "todo": return step["title"]?.string.map { "add the to-do \(quoted($0))" }
        default: return nil
        }
    }

    private static func endsWords(_ ends: JSONValue?) -> String? {
        guard let ends else { return "until I stop it" }
        switch ends["type"]?.string {
        case "date": return ends["date"]?.string.flatMap(date).map { "until \($0)" }
        case "runs": return whole(ends["runs"]).map { $0 == 1 ? "once" : "\($0) times" }
        case "mail": return ends["people"]?["name"]?.string.map { "until mail from \($0) arrives" }
        default: return nil
        }
    }

    /// "2026-12-31" as "December 31, 2026".
    static func date(_ day: String) -> String? {
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.timeZone = TimeZone(identifier: "UTC")
        parser.dateFormat = "yyyy-MM-dd"
        guard let date = parser.date(from: day) else { return nil }
        let printer = DateFormatter()
        printer.locale = Locale(identifier: "en_US")
        printer.timeZone = parser.timeZone
        printer.dateFormat = "MMMM d, yyyy"
        return printer.string(from: date)
    }

    /// "Thu, Jan 7 at 9:00 AM", in the owner's own time zone.
    static func moment(_ instant: String, timeZone: String) -> String? {
        guard let date = ISODate.parse(instant), let zone = TimeZone(identifier: timeZone) else { return nil }
        let printer = DateFormatter()
        printer.locale = Locale(identifier: "en_US")
        printer.timeZone = zone
        printer.dateFormat = "EEE, MMM d 'at' h:mm a"
        return printer.string(from: date)
    }

    /// Why a step did not run (`ROUTINE_WHY_WORDS`).
    static let why: [String: String] = [
        "rules": "Your rules no longer allow it",
        "connection": "The connection it needs is off or not answering",
        "account": "There is no account it can send from",
        "model": "The model on your Mac did not answer",
        "stopped": "You changed or stopped the routine meanwhile",
        "passed": "Its time had passed",
        "limit": "It had run too often that day",
        "failed": "Something went wrong",
    ]

    private static func whole(_ value: JSONValue?) -> Int? {
        value?.number.flatMap { Int(exactly: $0) }
    }

    private static func capital(_ text: String) -> String { text.prefix(1).uppercased() + text.dropFirst() }

    private static func list(_ items: [String]) -> String {
        items.count < 2 ? items.first ?? "" : "\(items.dropLast().joined(separator: ", ")) and \(items[items.count - 1])"
    }

    private static func quoted(_ text: String) -> String {
        var line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        // Counted as the web counts, in UTF-16 units.
        if line.utf16.count > 80 {
            while line.utf16.count > 79 { line.removeLast() }
            while line.last == " " { line.removeLast() }
            line += "\u{2026}"
        }
        return "\u{201C}\(line)\u{201D}"
    }
}
