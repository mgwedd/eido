import Foundation

/// The words of the day's line, the bills and the replies.
enum DayWords {
    /// Why Apple Calendar can't be read, by the cause core gives. A day is never called free then.
    static func unavailable(_ cause: String?) -> String {
        switch cause {
        case "access_refused": "Apple Calendar can't be read. Allow calendar access in Eido Helper on your Mac."
        case "open": "Apple Calendar is not answering. eido stopped reading it for now, after several tries."
        default: "Apple Calendar is not answering right now."
        }
    }

    // MARK: Events

    /// "11:00 AM".
    static func clock(_ date: Date, _ zone: TimeZone, locale: Locale = .current) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, timeZone: zone))
    }

    /// The time beside an event: when it begins, or until when while it is going on.
    static func time(
        _ event: DayEvent, in day: DateInterval, now: Date, zone: TimeZone, locale: Locale = .current
    ) -> String {
        if event.isAllDay || (event.start <= day.start && event.end >= day.end) { return "All day" }
        // One that is only proposed is not going on, whatever the time.
        let isGoingOn = !event.isProposed && event.start <= now && now < event.end
        guard isGoingOn || event.start < day.start else { return clock(event.start, zone, locale: locale) }
        return "until \(ending(event, in: day, zone: zone, locale: locale))"
    }

    /// The one time an event's row says: all of it at full size, and what is next of it in the chat.
    static func shown(
        _ event: DayEvent, whole: Bool, in day: DateInterval, now: Date, zone: TimeZone, locale: Locale = .current
    ) -> String {
        whole
            ? range(event, in: day, zone: zone, locale: locale)
            : time(event, in: day, now: now, zone: zone, locale: locale)
    }

    /// When an event ends: the time, or the day when it is a later one.
    private static func ending(
        _ event: DayEvent, in day: DateInterval, zone: TimeZone, locale: Locale
    ) -> String {
        guard event.end > day.end, let today = DueDay(day.start, in: zone), let last = DueDay(event.end, in: zone),
              last > today
        else { return clock(event.end, zone, locale: locale) }
        return today.days(to: last) == 1 ? "tomorrow" : last.text(today: today, locale: locale)
    }

    /// The whole time of an event, for the full size and for VoiceOver.
    static func range(
        _ event: DayEvent, in day: DateInterval, zone: TimeZone, locale: Locale = .current
    ) -> String {
        if event.isAllDay || (event.start <= day.start && event.end >= day.end) { return "All day" }
        let end = ending(event, in: day, zone: zone, locale: locale)
        if event.start < day.start { return "until \(end)" }
        let start = clock(event.start, zone, locale: locale)
        guard event.end > event.start else { return start }
        return event.end > day.end ? "\(start) until \(end)" : "\(start) to \(end)"
    }

    /// One event as VoiceOver says it: "Workshop call, 11:00 AM to 12:00 PM, overlaps with Boiler visit".
    static func spoken(
        _ row: DayLayout.Row, in day: DateInterval, now: Date, zone: TimeZone, locale: Locale = .current
    ) -> String {
        let event = row.event
        var parts = [event.name, range(event, in: day, zone: zone, locale: locale)]
        if event.isProposed {
            parts.append("proposed, waits for you")
        } else if event.end <= now, event.start < now {
            parts.append("over")
        } else if event.start <= now {
            parts.append("going on now")
        }
        if !row.overlaps.isEmpty { parts.append("overlaps with \(list(row.overlaps, locale: locale))") }
        return parts.joined(separator: ", ")
    }

    /// "Ada, Kai, and Lin", as the language joins names.
    static func list(_ names: [String], locale: Locale = .current) -> String {
        let formatter = ListFormatter()
        formatter.locale = locale
        return formatter.string(from: names) ?? names.joined(separator: ", ")
    }

    /// What stands where the events ahead would be when there are none. A day with nothing due and
    /// nothing waiting either `isClear`.
    static func free(_ plan: DayPlan, isClear: Bool) -> String? {
        guard plan.isOver else { return nil }
        if isClear { return "Nothing is due and Apple Calendar is clear." }
        return plan.past.isEmpty ? "No events today in Apple Calendar." : nil
    }

    // MARK: What is behind

    /// "3 done", or nothing when nothing was.
    static func done(_ count: Int, isCut: Bool) -> String? {
        guard count > 0 else { return nil }
        return isCut ? "More than \(count) done" : "\(count) done"
    }

    /// "1 didn't go through", said with less certainty when that is not known.
    static func notRun(_ items: [DayNotRun]) -> String? {
        guard !items.isEmpty else { return nil }
        let isUnknown = items.allSatisfy { $0.outcome == "unknown" }
        return isUnknown ? "\(items.count) may not have gone through" : "\(items.count) didn't go through"
    }

    /// "Gmail stopped", "Gmail and Proton Mail stopped" or "3 connections stopped".
    static func stopped(_ connections: [DayConnection], locale: Locale = .current) -> String {
        connections.count > 2
            ? "\(connections.count) connections stopped"
            : "\(list(connections.map(\.title), locale: locale)) stopped"
    }

    static func waiting(_ count: Int) -> String {
        count == 1 ? "1 waits for you" : "\(count) wait for you"
    }

    // MARK: Days

    /// "2 days late", "due today", "due Dec 29, in 5 days".
    static func due(_ day: DueDay?, today: DueDay, locale: Locale = .current) -> String {
        guard let day else { return "no due date" }
        let away = today.days(to: day)
        switch away {
        case ..<0: return away == -1 ? "1 day late" : "\(-away) days late"
        case 0: return "due today"
        case 1: return "due tomorrow"
        case 2...30: return "due \(day.text(today: today, locale: locale)), in \(away) days"
        default: return "due \(day.text(today: today, locale: locale))"
        }
    }

    /// "$412.80". Nil when the document gave no amount.
    static func amount(_ item: DueItem, locale: Locale = .current) -> String? {
        item.amount.map { DueMoney.text(cents: $0.amountCents, currency: $0.currency, locale: locale) }
    }

    /// "Looks paid: $186.00 to RIVERSIDE ELEC on Oct 28". The payee is written as the bank wrote it.
    static func looksPaid(_ hint: PaidHint, today: DueDay, locale: Locale = .current) -> String {
        let amount = DueMoney.text(cents: hint.amountCents, currency: hint.currency, locale: locale)
        return "Looks paid: \(amount) to \(ApprovalText.line(hint.payee)) on \(paidDay(hint, today: today, locale: locale))"
    }

    static func paidDay(_ hint: PaidHint, today: DueDay, locale: Locale = .current) -> String {
        DueDay(String(hint.paidOn.prefix(10)))?.text(today: today, locale: locale) ?? ApprovalText.line(hint.paidOn)
    }

    // MARK: Problems

    /// What could not be read, in one line. When the Mac can't be reached at all, that is the one
    /// thing to say.
    static func problem(
        _ reads: [(what: String, problem: LoadProblem?)], locale: Locale = .current
    ) -> String? {
        let failed = reads.filter { $0.problem != nil }
        guard let first = failed.first else { return nil }
        if failed.contains(where: { $0.problem == .offline }) { return LoadProblem.offline.message }
        if failed.count > 2 { return "Some of your day could not be loaded." }
        let others = failed.dropFirst().map { read -> String in
            read.what.prefix(1).lowercased() + String(read.what.dropFirst())
        }
        return "\(list([first.what] + others, locale: locale)) could not be loaded."
    }
}

/// Where a line of the brief leads, and which lines there are.
extension MorningBrief {
    enum Target: Equatable, Sendable {
        case bill(String), bills, replies
        /// A detail read from a document, whose card core opens on request.
        case confirm(Int)
    }

    /// A line with no source to check it against is not shown.
    private static func isShown(_ line: BriefLine) -> Bool {
        switch line.kind {
        case "more": true
        case "deferred": target(line) != nil
        default: line.source.map { !$0.documentId.isEmpty } ?? false
        }
    }

    private static func waits(_ line: BriefLine) -> Bool { line.kind == "deferred" || line.deferred == true }

    var mainLines: [BriefLine] { lines.filter { Self.isShown($0) && !Self.waits($0) } }
    /// What eido held for the brief because it can wait.
    var laterLines: [BriefLine] { lines.filter { Self.isShown($0) && Self.waits($0) } }

    static func target(_ line: BriefLine) -> Target? {
        if line.kind == "more" { return line.ledger.type == "replies" ? .replies : .bills }
        if line.ledger.type == "extraction" {
            guard let id = line.ledger.id.flatMap({ Int($0) }), id > 0 else { return nil }
            return .confirm(id)
        }
        if line.reply == true { return .replies }
        guard line.ledger.type == "obligation", let id = line.ledger.id else { return nil }
        return .bill(id)
    }

    /// The line, and that its bill looks paid.
    static func text(_ line: BriefLine, today: DueDay, locale: Locale = .current) -> String {
        let text = ApprovalText.line(line.text)
        guard let hint = line.looksPaid else { return text }
        return "\(text), looks paid \(DayWords.paidDay(hint, today: today, locale: locale))"
    }

    /// When it was made: "7:02 AM", with the day when that was not today.
    func madeAt(today: DueDay, zone: TimeZone, locale: Locale = .current) -> String? {
        guard let made = ISODate.parse(generatedAt) else { return nil }
        let time = DayWords.clock(made, zone, locale: locale)
        guard let day = DueDay(date), day < today else { return time }
        return "\(day.text(today: today, locale: locale)), \(time)"
    }
}
