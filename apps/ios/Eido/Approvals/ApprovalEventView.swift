import SwiftUI

/// A proposed event drawn on its own day, dashed, among what Apple Calendar has there, and a line
/// from it to each guest.
struct ApprovalEventView: View {
    let event: ApprovalEvent
    let state: FlowState
    let session: Session
    @State private var loader: Loader<ApprovalReads.DayEvents?>
    @Environment(\.dynamicTypeSize) private var typeSize
    private let clock: ApprovalClock

    init(event: ApprovalEvent, state: FlowState, session: Session) {
        self.event = event
        self.state = state
        self.session = session
        let clock = ApprovalClock.device
        self.clock = clock
        let core = session.core
        let day = clock.dayKey(event.start)
        _loader = State(initialValue: session.loader {
            try await ApprovalReads.events(on: day, timeZone: clock.timeZone, core: core)
        })
    }

    private var around: ApprovalReads.DayEvents? { loader.value ?? nil }

    var body: some View {
        let day = ApprovalDay(event: event, around: around?.events ?? [], clock: clock)
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: day.day)
                .font(.headline)
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if typeSize.isAccessibilitySize || day.isCrowded {
                ApprovalDayList(day: day, state: state)
            } else {
                ApprovalDayDrawing(day: day, state: state)
            }
            ForEach(Array(day.overlaps.enumerated()), id: \.offset) { _, overlap in
                Text(verbatim: overlap).fontWeight(.medium).foregroundStyle(Palette.waiting)
            }
            context(day)
            if let guests = event.guests { people(guests) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task { if loader.value == nil { await loader.refresh() } }
    }

    /// What the rest of the day is, and what is not known about it.
    @ViewBuilder
    private func context(_ day: ApprovalDay) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let now = day.now { Text(verbatim: "In your calendar now: \(now)") }
            if !day.allDay.isEmpty { Text(verbatim: "All day: \(day.allDay.joined(separator: ", "))") }
            if loader.problem != nil {
                Text("The rest of that day can't be read right now")
            } else if let around {
                Text(around.isStale
                    ? "The rest is Apple Calendar as last read. It can't be read right now."
                    : "The rest is your Apple Calendar only")
            } else if loader.readAt != nil {
                Text("The rest of that day can't be shown by this version of eido on your Mac")
            }
        }
        .font(.subheadline)
        .foregroundStyle(Palette.muted)
        if loader.problem != nil {
            Button("Try again") { Task { await loader.refresh() } }.buttonStyle(.outline)
        }
    }

    @ViewBuilder
    private func people(_ guests: [ApprovalPerson]) -> some View {
        if guests.isEmpty {
            Text("No guests").foregroundStyle(Palette.muted)
        } else {
            ApprovalPeople(people: guests, state: state)
        }
    }
}

/// The hours of the day as a drawing. VoiceOver hears it as a list.
struct ApprovalDayDrawing: View {
    let day: ApprovalDay
    let state: FlowState
    @ScaledMetric(relativeTo: .footnote) private var hourHeight: CGFloat = 62
    @ScaledMetric(relativeTo: .footnote) private var labels: CGFloat = 52

    private var height: CGFloat { CGFloat(day.end.timeIntervalSince(day.start) / 3600) * hourHeight }

    private func y(_ date: Date) -> CGFloat {
        CGFloat(date.timeIntervalSince(day.start) / 3600) * hourHeight
    }

    var body: some View {
        GeometryReader { space in
            ZStack(alignment: .topLeading) {
                ForEach(day.hours) { hour in
                    line(hour, width: space.size.width)
                }
                ForEach(day.blocks) { block in
                    placed(block, width: max(0, space.size.width - labels))
                }
            }
        }
        .frame(height: height)
        // Room for half of the first and the last label.
        .padding(.vertical, 9)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(ApprovalDayList.spoken(day, state: state))
    }

    private func line(_ hour: ApprovalDay.Hour, width: CGFloat) -> some View {
        HStack(spacing: 8) {
            Text(verbatim: hour.label)
                .font(.caption)
                .foregroundStyle(Palette.muted)
                .frame(width: max(0, labels - 8), alignment: .trailing)
            Rectangle().fill(Palette.border).frame(height: 1)
        }
        .frame(width: width, height: 18)
        .offset(y: y(hour.at) - 9)
    }

    private func placed(_ block: ApprovalDay.Block, width: CGFloat) -> some View {
        let column = width / CGFloat(block.lanes)
        let top = max(0, y(block.start))
        let bottom = min(height, y(block.end))
        return shape(block, height: max(24, bottom - top - 2), top: top)
            .frame(width: max(0, column - 4), height: max(24, bottom - top - 2), alignment: .topLeading)
            .offset(x: labels + column * CGFloat(block.lane), y: top + 1)
    }

    private func shape(_ block: ApprovalDay.Block, height: CGFloat, top: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            if block.isProposed {
                RoundedRectangle(cornerRadius: 8).fill(Palette.background)
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(state.color, style: state == .waiting ? .flowWaiting : .flow)
            } else {
                RoundedRectangle(cornerRadius: 8).fill(Palette.well)
                if let shared = block.shared { overlap(shared, top: top, height: height) }
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: block.title)
                    .font(.footnote.weight(block.isProposed ? .semibold : .medium))
                    .foregroundStyle(Palette.ink)
                if height > 44 {
                    Text(verbatim: block.times).font(.caption).foregroundStyle(Palette.muted)
                }
            }
            .padding(.leading, block.shared == nil ? 10 : 14)
            .padding(.top, 4)
            .padding(.trailing, 6)
            .frame(maxWidth: .infinity, maxHeight: height, alignment: .topLeading)
            .clipped()
        }
    }

    /// The shared time, filled in at the edge of the event that is already there.
    private func overlap(_ shared: DateInterval, top: CGFloat, height: CGFloat) -> some View {
        let from = min(height, max(0, y(shared.start) - top))
        let to = min(height, max(from, y(shared.end) - top))
        return RoundedRectangle(cornerRadius: 3)
            .fill(Palette.waiting)
            .frame(width: 7, height: max(4, to - from))
            .offset(y: from)
    }
}

/// The same day as rows, for large text and for a crowded hour.
struct ApprovalDayList: View {
    let day: ApprovalDay
    let state: FlowState

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Self.inOrder(day)) { block in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: block.isProposed ? state : .done)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: block.title)
                            .fontWeight(block.isProposed ? .semibold : .regular)
                            .foregroundStyle(Palette.ink)
                        Text(verbatim: block.times).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Self.words(block, state: state))
            }
        }
    }

    private static func inOrder(_ day: ApprovalDay) -> [ApprovalDay.Block] {
        day.blocks.sorted { $0.start < $1.start }
    }

    private static func words(_ block: ApprovalDay.Block, state: FlowState) -> String {
        "\(block.isProposed ? "\(state.spoken): " : "")\(block.title), \(block.times)"
    }

    static func spoken(_ day: ApprovalDay, state: FlowState) -> String {
        inOrder(day).map { words($0, state: state) }.joined(separator: ". ")
    }
}
