import Foundation

/// How the copy on this iPhone is told, in the owner's words.
enum PocketWords {
    static let title = "Copy on this iPhone"

    // MARK: - How old it is

    /// "As of 9:40 this morning". It stands on every page of the copy.
    static func age(_ made: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> String {
        "As of \(moment(made, now: now, calendar: calendar, locale: locale))"
    }

    /// "9:40 this morning", "yesterday at 9:40 PM", "Dec 5 at 9:40 AM", with the year when it is another one.
    static func moment(
        _ date: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current
    ) -> String {
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        let time = date.formatted(style.hour().minute())
        if calendar.isDate(date, inSameDayAs: now) {
            // The part of the day says what AM and PM would.
            var named = calendar
            named.locale = locale
            let bare = [named.amSymbol, named.pmSymbol]
                .reduce(time) { $0.replacingOccurrences(of: $1, with: "") }
                .trimmingCharacters(in: .whitespaces)
            let hour = calendar.component(.hour, from: date)
            return "\(bare) this \(hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening")"
        }
        if let before = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: before) {
            return "yesterday at \(time)"
        }
        let day = style.month(.abbreviated).day()
        let isThisYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return "\(date.formatted(isThisYear ? day : day.year())) at \(time)"
    }

    /// `moment` at the start of a line.
    static func sentence(_ date: Date, now: Date = Date()) -> String {
        let words = moment(date, now: now)
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// "Fri, Dec 25, 2026"
    static func day(_ date: Date) -> String { ApprovalClock.device.day(date) }

    static func size(_ bytes: Int, locale: Locale = .current) -> String {
        Int64(bytes).formatted(.byteCount(style: .file).locale(locale))
    }

    static func days(_ count: Int) -> String { count == 1 ? "1 day" : "\(count) days" }

    // MARK: - The parts of a life

    /// The order in which the first page shows them.
    static let areas: [PocketArea] = [.email, .texts, .calendar, .todos, .money, .docs]

    static func name(_ area: PocketArea) -> String {
        switch area {
        case .email: "Email"
        case .texts: "Texts"
        case .calendar: "Calendar"
        case .todos: "To-dos"
        case .money: "Money"
        case .docs: "Documents"
        // One that a newer eido added.
        default: ApprovalText.line(area.rawValue)
        }
    }

    static func symbol(_ area: PocketArea) -> String {
        switch area {
        case .email: "envelope"
        case .texts: "bubble.left.and.bubble.right"
        case .calendar: "calendar"
        case .todos: "checklist"
        case .money: "banknote"
        case .docs: "doc.text"
        default: "tray"
        }
    }

    /// "1,204, since Jun 2025"
    static func holds(_ area: PocketManifest.Area, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let count = area.items.formatted(.number.locale(locale))
        guard let from = area.from.flatMap({ PocketDate.parse($0, isDay: false, calendar: calendar) }) else { return count }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        return "\(count), since \(from.formatted(style.month(.abbreviated).year()))"
    }

    /// "December 2026", for a month as the copy names it.
    static func month(_ name: String, locale: Locale = .current) -> String {
        guard let start = PocketDate.parse("\(name)-01T00:00:00Z", isDay: false) else { return "No date" }
        return start.formatted(Date.FormatStyle(locale: locale, timeZone: .gmt).month(.wide).year())
    }

    static let missing = "Some is still to come."
    static let leftOut = "Your rules leave some of it on your Mac."

    /// What of a thing did not come along, or nil when all of it did.
    static func stays(_ row: PocketRow) -> String? {
        switch row.shown {
        case .every: nil
        case .about: "The text stays on your Mac."
        case .who, .count: "What it says stays on your Mac."
        }
    }

    // MARK: - Why something did not work

    /// Why the copy, or something in it, did not open. Nil where nothing went wrong.
    static func trouble(_ error: any Error) -> String? {
        switch error {
        case DeviceKeyError.cancelled: "\(Biometry.here.name) was cancelled. Nothing was opened."
        case DeviceKeyError.biometryFailed: "\(Biometry.here.name) did not match. Nothing was opened."
        case DeviceKeyError.keyMissing, PocketError.keyLost: lost
        case PocketError.tooOld: "Your Mac was not reached for too long, so the copy stays closed until it is."
        case PocketError.clockBehind: "This iPhone's clock is behind, so the copy stays closed until your Mac is reached."
        case PocketError.noCopy: "There is no copy on this iPhone."
        case PocketError.closed, is CancellationError: nil
        default: "The copy can't be read now. Try again when your Mac is there."
        }
    }

    static let lost = "\(Biometry.here.name) was set up anew, so nothing opens this copy any more. Ask your Mac for a new one."

    /// Why the copy is not here any more.
    static func end(_ end: PocketEnd) -> String {
        switch end {
        case .turnedOffOnMac: "The copy was turned off on your Mac, so it is gone from this iPhone."
        case .turnedOffHere: "You turned the copy off. It is gone from this iPhone."
        case .removed: "This iPhone was removed from eido, and the copy went with it."
        }
    }

    /// Why nothing was kept in the outbox, or nothing signed.
    static func notKept(_ error: any Error, isApproval: Bool = false) -> String {
        let nothing = isApproval ? "Nothing was approved." : "Nothing was kept."
        return switch error {
        case DeviceKeyError.cancelled, is OwnerSigner.Busy: nothing
        case DeviceKeyError.biometryFailed: "\(Biometry.here.name) did not match. \(nothing)"
        case DeviceKeyError.keyMissing where isApproval: "This iPhone can no longer approve. Set it up again from your Mac."
        case DeviceKeyError.keyMissing, PocketOutbox.Problem.isLost: lostOutbox
        case PocketOutbox.Problem.alreadyDecided: "You answered this here before."
        case PocketOutbox.Problem.needsOriginal: "The email it passes on is not in the copy, so decide this on your Mac."
        case PocketOutbox.Problem.unreadable: "eido can't show all of this here, so decide it on your Mac."
        case PocketOutbox.Problem.incomplete: "Something is missing, or it is too long."
        case PocketOutbox.Problem.hasLeft: "It is on its way, so it can't be changed any more."
        case PocketError.closed, PocketOutbox.Problem.closed: "The copy closed. Open it and try again."
        default: "This could not be kept. There may be no room on this iPhone."
        }
    }

    static let lostOutbox =
        "\(Biometry.here.name) was set up anew, so what you wrote here can't be opened any more."
    /// Said where something is written, before it can happen.
    static let staysHere =
        "It is kept sealed on this iPhone until your Mac has it. If \(Biometry.here.name) is set up anew before that, it is lost."

    // MARK: - Collecting

    /// What the last visit to the Mac came to, where the owner has to know.
    static func outcome(_ outcome: PocketOutcome?, missing: Int) -> (text: String, isProblem: Bool)? {
        switch outcome {
        case .noRoom: ("There is no room for the rest of the copy. Make some on this iPhone.", true)
        case .unknownTicket: ("Your Mac does not know this copy any more. Ask for a new one.", true)
        case .busy: ("Your Mac is still making it.", false)
        case .failed where missing > 0: ("Not all of it came. eido tries again by itself.", false)
        default: nil
        }
    }
}

// MARK: - The outbox

/// How something in the outbox stands: one short line, and what else there is to know.
struct PocketStateWords: Equatable, Sendable {
    let state: FlowState
    let line: String
    var more: String?
    /// On its way to somewhere, and not there.
    var isOpen = false

    init(_ state: FlowState, _ line: String, _ more: String? = nil, isOpen: Bool = false) {
        self.state = state
        self.line = line
        self.more = more
        self.isOpen = isOpen
    }

    /// Only the Mac's own answer says that something was done or not done. Until it has spoken, nothing
    /// here does.
    init(_ entry: PocketEntry) {
        let kind = entry.decision?.kind ?? ""
        let isYes = entry.decision?.isApproval == true
        let isDraft = entry.decision == nil
        switch entry.state {
        case .kept where isDraft:
            self.init(.waiting, "On this iPhone", "It goes to your Mac when the two meet.")
        case .kept:
            self.init(
                .waiting, isYes ? "Approved here, and nothing has happened yet" : "Turned down here",
                isYes ? "Your Mac does it when the two meet." : "Your Mac hears of it when the two meet. Until then it waits there.")
        case .needsChoice(let choice):
            self.init(.waiting, Self.question(choice.target), "Then it goes on.")
        case .sending:
            self.init(.waiting, "On its way")
        case .mayHaveRun(canAsk: true):
            self.init(
                .waiting, isDraft ? "Sent, and no answer came" : "It may have been done",
                "eido finds out when the two meet again.")
        case .mayHaveRun(canAsk: false):
            self.init(
                .stopped, "It may have been done",
                "eido was restored from a backup, and nobody can tell any more. Look for yourself before you approve it again.")
        case .proposed(let proposed):
            self.init(.waiting, "Your Mac has it, and it waits for your yes", Self.since(proposed))
        case .done(let execution) where isYes:
            guard let execution else {
                self.init(.done, "Your Mac took your yes", "What eido did says how it ended.")
                return
            }
            let result = DecisionResult.Execution(rawValue: execution) ?? .unknown
            let words = ApprovalOutcome.sentences(ApprovalWords.outcome(result, kind: kind))
            self.init(result == .executed || result == .running ? .done : .stopped, words.first, words.rest, isOpen: result == .running)
        case .done:
            self.init(.done, "Turned down", ApprovalWords.isSend(kind) ? "Nothing was sent." : "Nothing was changed.")
        case .turnedDownElsewhere:
            self.init(.stopped, "Turned down before this arrived", isYes ? "Your yes was not used." : nil)
        case .approvedElsewhere:
            self.init(
                .stopped, "Approved before this arrived",
                isYes ? "Your yes from here was not used." : "Your no came too late. What eido did says what became of it.")
        case .replaced:
            self.init(.stopped, "Changed before this arrived", "Your answer was for the version before, and was not used.")
        case .lapsed:
            self.init(.stopped, "Its time was up", "Nothing was done.")
        case .refused(let code):
            self.init(.stopped, isDraft ? "Your Mac did not take it" : "Your answer was not used", Self.refusal(code, isDraft: isDraft))
        case .notRun(let why):
            self.init(.stopped, "Not done, and it still waits for you", Self.why(why))
        }
    }

    private static func question(_ target: String) -> String {
        switch target {
        case "mail_connector": "Which account does it go out from?"
        case "apple_calendar": "Which calendar?"
        case "apple_reminder_list", "things_list": "Which list?"
        default: "Which one?"
        }
    }

    private static func since(_ proposed: PocketEntry.Proposed) -> String? {
        let newer: String? = proposed.newer == 0
            ? nil : proposed.newer == 1 ? "1 message came since you wrote it." : "\(proposed.newer) messages came since you wrote it."
        let others: String? = proposed.alsoWaiting.isEmpty ? nil : "Another answer there waits too."
        let said = [newer, others].compactMap { $0 }
        return said.isEmpty ? nil : said.joined(separator: " ")
    }

    private static func why(_ why: PocketEntry.NotRun) -> String {
        switch why {
        case .copyOff: "The copy was turned off or replaced before your yes arrived, which ended it."
        case .deviceRemoved: "This iPhone was removed from eido or set up again before your yes arrived, which ended it."
        case .restored: "eido was restored from a backup before your yes arrived, which ended it."
        }
    }

    /// The codes of core and the gate that the owner can do something about. Any other is said as it is.
    private static func refusal(_ code: String, isDraft: Bool) -> String {
        switch code {
        case "forbidden", "closed": "Your rules no longer let this be done, so it was let go."
        case "let_go": "eido had let it go before this arrived."
        case "verification_failed": "It could not be checked, so nothing was done. Decide it again."
        case "not_found" where isDraft, "gone": "What it is about is no longer there."
        case "not_found": "It no longer waits."
        case "no_recipient": "eido knows no address to answer to."
        case "group_conversation": "eido can't answer a group. Send it yourself in Messages."
        case "service_cannot_send": "eido can't send to this conversation. Send it yourself in Messages."
        case "no_calendar": "Your Mac has no calendar for it."
        case "connector_disabled": "The connection it needs is turned off on your Mac."
        default: "Reason: \(ApprovalText.line(code.replacingOccurrences(of: "_", with: " ")))."
        }
    }
}

extension PocketEntry {
    /// "Reply to Kitchen tap", "Email to ada@example.com", "To-do: Buy filters".
    var title: String {
        switch content {
        case .decision(let decision): decision.title.map(ApprovalText.line) ?? ApprovalWords.action(decision.kind)
        case .draft(.reply(let reply)): reply.about.map { "Reply: \(ApprovalText.line($0))" } ?? "Reply"
        case .draft(.email(let email)):
            "Email to \(email.to.first.map(ApprovalText.line) ?? "nobody")" + (email.to.count > 1 ? " and \(email.to.count - 1) more" : "")
        case .draft(.todo(let todo)): "To-do: \(ApprovalText.line(todo.title))"
        case .draft(.event(let event)): "Event: \(ApprovalText.line(event.title))"
        }
    }

    /// The Mac has said something about it that the owner should see.
    var needsLook: Bool {
        switch state {
        case .kept, .sending, .mayHaveRun(canAsk: true), .proposed: false
        case .done(let execution): decision?.isApproval == true && execution != nil && execution != "executed" && execution != "running"
        case .needsChoice, .mayHaveRun, .turnedDownElsewhere, .approvedElsewhere, .replaced, .lapsed, .refused, .notRun: true
        }
    }
}
