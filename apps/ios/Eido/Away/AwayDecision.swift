import Foundation
import Observation

/// One proposal of the copy, from reading it to answering it. The answer waits on this iPhone: nothing
/// happens before the Mac has it, and only the Mac says what became of it.
@MainActor
@Observable
final class AwayDecision {
    enum Step: Equatable {
        /// On screen and waiting for the owner. It may be one that can only be turned down.
        case ready
        case approved
        case turnedDown
        /// A yes or a no to it was in the outbox before.
        case answered
    }

    let waiting: PocketWaiting
    let content: ApprovalContent?
    let facts: ApprovalFacts?
    /// The email it answers or passes on, as the copy has it.
    private(set) var original: Loader<ApprovalReads.Original>?
    /// The copy was looked through for that email and does not hold its text.
    private(set) var lacksOriginal = false
    private(set) var step: Step
    private(set) var isWorking = false
    private(set) var problem: String?

    @ObservationIgnored private let pocket: Pocket
    @ObservationIgnored private var passedOn: PocketItem?
    private let pause: ApprovalPause

    init(_ waiting: PocketWaiting, pocket: Pocket, clock: ApprovalClock = .device, pause: Duration = ApprovalPause.usual) {
        self.waiting = waiting
        self.pocket = pocket
        // A read value is confirmed on the Mac, where its document is.
        content = waiting.kind == "confirm.field" ? nil : waiting.approval.flatMap { ApprovalContent($0, clock: clock) }
        facts = waiting.approval.map { ApprovalFacts($0.prepared, clock: clock) }
        step = pocket.outbox.isDecided(waiting.intentId) ? .answered : .ready
        self.pause = ApprovalPause(pause)
        self.pause.start()
    }

    /// Whether there is anything here to approve. Without it only a no is left.
    var isWhole: Bool { content != nil && facts?.held == nil && !needsMissingOriginal && !needsSenders }

    private var isForward: Bool { waiting.kind == "email.forward" }
    private var needsMissingOriginal: Bool { isForward && lacksOriginal }
    /// Whose mail a clear-out takes is read from the Mac, and has to be on screen before it can be approved.
    private var needsSenders: Bool { waiting.kind == "email.sort" }

    /// What a forward passes on has to be on screen before it can go.
    var waitsForOriginal: Bool { isForward && original == nil && !lacksOriginal }

    var canApprove: Bool { step == .ready && isWhole && !waitsForOriginal && !isWorking && pause.isOver }
    var canTurnDown: Bool { step == .ready && !isWorking }

    /// Why it can only be turned down here, in one line.
    var limit: String? {
        guard step == .ready, !isWhole else { return nil }
        if waiting.kind == "confirm.field" { return "This is a value to confirm, which you do on your Mac." }
        if needsSenders { return "Only your Mac can show whose mail this clears, so approve it there." }
        if content == nil { return "eido can't show all of this here. You can turn it down, or decide it on your Mac." }
        if needsMissingOriginal { return "The email it passes on is not in the copy, so approve it on your Mac." }
        // Why the gate held it stands with its other sentences.
        return nil
    }

    /// Looks for the email it is about in the copy.
    func readOriginal(in library: PocketLibrary) async {
        guard let id = content?.message?.original?.documentId, original == nil, !lacksOriginal else { return }
        do {
            guard let item = try await library.item(.email, source: nil, ref: id), let body = item.body else {
                lacksOriginal = true
                return
            }
            let row = item.row
            let found = ApprovalReads.Original(
                subject: row.title.map(ApprovalText.line),
                sender: (row.facts["from"]?.string ?? row.who).map(ApprovalText.line) ?? "Unknown sender",
                date: row.date, text: ApprovalText.visible(body), isCut: row.facts["cut"]?.bool ?? false,
                attachments: (row.facts["attachments"]?.strings ?? []).map(ApprovalText.line), signs: [])
            let loader = Loader<ApprovalReads.Original>(onRefused: { false }) { found }
            loader.set(found)
            passedOn = item
            original = loader
            // A forward can be approved from here on, and that has to be read first.
            if isForward { pause.start() }
        } catch {
            // Closed, or replaced by a newer copy, which asks again.
        }
    }

    /// Face ID over what is on screen, and into the outbox.
    func approve() async {
        guard canApprove else { return }
        isWorking = true
        problem = nil
        defer { isWorking = false }
        do {
            try await pocket.approve(waiting, original: passedOn)
            step = .approved
        } catch PocketOutbox.Problem.alreadyDecided {
            step = .answered
        } catch {
            problem = PocketWords.notKept(error, isApproval: true)
        }
    }

    /// Needs no Face ID, here as anywhere.
    func turnDown(_ reason: RejectReason?) async {
        guard canTurnDown else { return }
        isWorking = true
        problem = nil
        defer { isWorking = false }
        do {
            try await pocket.outbox.turnDown(waiting, reason: reason)
            step = .turnedDown
        } catch PocketOutbox.Problem.alreadyDecided {
            step = .answered
        } catch {
            problem = PocketWords.notKept(error)
        }
    }
}

extension ApprovalCalendar {
    /// The day around a proposed event, from the copy. It is as old as the copy is, and says so.
    static func copy(_ library: PocketLibrary) -> ApprovalCalendar {
        ApprovalCalendar { event, clock in
            Loader<ApprovalReads.DayEvents?>(onRefused: { false }) { try await AwayCalendar.events(around: event, clock: clock, in: library) }
        }
    }
}

enum AwayCalendar {
    static func events(
        around event: ApprovalEvent, clock: ApprovalClock, in library: PocketLibrary
    ) async throws -> ApprovalReads.DayEvents? {
        let age = library.contents.builtAt.map { PocketWords.moment($0, now: clock.now, calendar: clock.calendar, locale: clock.locale) }
        // The copy can't tell which of its events this one changes, and would show it as another.
        guard event.changes == nil else {
            return ApprovalReads.DayEvents(events: [], caution: "The rest of that day is not shown here.")
        }
        let start = clock.calendar.startOfDay(for: event.start)
        let days = ApprovalDay.days(of: event, clock: clock).keys.count
        let end = clock.calendar.date(byAdding: .day, value: days, to: start) ?? event.end
        let found = try await library.events(from: start, to: end)
        let events = found.rows.compactMap { row -> ApprovalReads.DayEvent? in
            guard let date = row.date else { return nil }
            return ApprovalReads.DayEvent(
                id: row.ref, title: row.title ?? "", start: date.formatted(.iso8601), end: (row.ends ?? date).formatted(.iso8601),
                allDay: row.isAllDay)
        }
        var caution = "The rest is from the copy" + (age.map { ", as of \($0)." } ?? ".")
        if found.missing > 0 { caution += " \(PocketWords.missing)" }
        return ApprovalReads.DayEvents(events: events, caution: caution)
    }
}
