import SwiftUI

/// The words for a proposal whose time runs out: when it lapses, and those that lapsed.
enum ApprovalLapse {
    /// "Lapses Saturday, 3:10 PM" within the week, "Lapses today, 3:10 PM" or "Lapses Jan 30, 3:10 PM"
    /// otherwise. Nil when the gate gave no time that reads.
    static func line(_ lapsesAt: String?, clock: ApprovalClock) -> String? {
        guard let lapsesAt, let at = ISODate.parse(lapsesAt) else { return nil }
        let calendar = clock.calendar
        let days = calendar.dateComponents(
            [.day], from: calendar.startOfDay(for: clock.now), to: calendar.startOfDay(for: at)).day ?? 0
        let style = Date.FormatStyle(locale: clock.locale, calendar: calendar, timeZone: clock.timeZone)
        let day = switch days {
        case 0: "today"
        case 1: "tomorrow"
        case 2...6: at.formatted(style.weekday(.wide))
        default: at.formatted(style.month(.abbreviated).day())
        }
        return "Lapses \(day), \(clock.time(at))"
    }

    /// "It waited too long, so eido let it go \u{00B7} Thu, Jan 7, 2027, 10:00 AM EST"
    static func detail(_ item: LapsedItem, clock: ApprovalClock) -> String {
        let why = ActivityHistoryWords.lapses[item.reason] ?? "eido let it go"
        guard let at = ISODate.parse(item.lapsedAt) else { return why }
        return "\(why) \u{00B7} \(clock.moment(at))"
    }

    static func name(_ item: LapsedItem) -> String {
        item.title.map(ApprovalText.line) ?? ApprovalWords.describe(item.kind)
    }

    /// Why putting one up again did not work.
    static func againFailure(_ error: any Error) -> String {
        switch error {
        case APIError.http(_, "already_decided"): "It was already proposed again."
        case APIError.http(_, "lapsed"): "It can't be proposed again: its event has begun."
        case APIError.http(_, "forbidden"): "Not proposed. Your access rules no longer let this be done."
        case APIError.http(_, "unavailable"): "Not proposed. eido couldn't read Messages. Try again."
        case APIError.unreachable: "Can't reach your Mac. Try again."
        default: "Couldn't propose it again. Try again."
        }
    }
}

/// One proposal whose time was up before it ran, as `GET /api/gate/approvals` lists it. Nothing was done.
struct LapsedItem: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let kind: String
    let title: String?
    let lapsedAt: String
    let reason: String
    /// The gate can put it up again. Not once its event has begun.
    let again: Bool
}

/// "3 lapsed", under what waits, each with a way to propose it again where the gate has one.
struct LapsedFold: View {
    let waiting: WaitingList
    let open: (String) -> Void
    @State private var isOpen = false

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(waiting.lapsed) { item in row(item) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 8)
        } label: {
            Text("\(waiting.lapsed.count) lapsed").leadingLines()
        }
        .font(.subheadline)
        .tint(Palette.muted)
        .multilineTextAlignment(.leading)
    }

    private func row(_ item: LapsedItem) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: ApprovalLapse.name(item)).foregroundStyle(Palette.ink)
            Text(verbatim: ApprovalLapse.detail(item, clock: .device)).font(.subheadline).foregroundStyle(Palette.muted)
            if item.again {
                ProposeAgainButton(waiting: waiting, intentId: item.id, weight: .outline, open: open)
                    .accessibilityLabel("Propose again: \(ApprovalLapse.name(item))")
            }
        }
        .multilineTextAlignment(.leading)
    }
}

/// Puts a lapsed change up again: it then waits for approval like any other. Nothing runs.
struct ProposeAgainButton: View {
    let waiting: WaitingList
    let intentId: String
    let weight: EidoButtonStyle.Weight
    /// Called with the new proposal.
    let open: (String) -> Void

    var body: some View {
        Button(waiting.proposing == intentId ? "Proposing\u{2026}" : "Propose again") {
            Task { if let made = await waiting.proposeAgain(intentId) { open(made) } }
        }
        .buttonStyle(EidoButtonStyle(weight: weight, wide: false))
        .disabled(waiting.proposing != nil)
    }
}
