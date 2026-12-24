import SwiftUI

/// The owner's day as one line: what is behind, now, what waits, and what is ahead.
struct DayLine: View {
    let model: DayModel
    let session: Session
    let size: ThingSize
    let now: Date
    /// The folded groups the owner opened.
    @State private var opened: Set<String> = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            behind
            past
            nowRow
            if session.waiting.count > 0 { WaitingRow(count: session.waiting.count, gutter: gutter, session: session) }
            LateRow(items: model.dueItems(now) { $0 < 0 }, today: today, gutter: gutter, session: session)
            calendar
            dueRows(model.dueItems(now) { $0 == 0 }, words: "due today")
            tomorrow
        }
    }

    private var today: DueDay? { model.today(now) }
    private var gutter: CGFloat { DayGrid.gutter(tracks: plan.tracks) }

    /// The events on the line. None while the calendar can't be read: what eido kept of it may be old.
    private var plan: DayPlan {
        let shown = model.events.value.map { day in
            day.unavailable == nil ? day.events + day.proposed(session.waiting.items) : []
        } ?? []
        return DayPlan(events: shown, day: model.events.value?.interval ?? DateInterval(start: now, duration: 0), now: now)
    }

    @ViewBuilder
    private var behind: some View {
        let done = DayWords.done(model.doneCount(now), isCut: model.done.value?.isCut ?? false)
        let notRun = DayWords.notRun(model.didNotRun(now))
        if done != nil || notRun != nil {
            DoneRow(done: done, notRun: notRun, gutter: gutter, session: session)
        }
        if !model.stopped.isEmpty {
            StoppedRow(connections: model.stopped, gutter: gutter, session: session)
        }
    }

    private var nowRow: some View {
        DayRow(gutter: gutter) {
            MarkRail { Circle().fill(Palette.ink).frame(width: 13, height: 13) }
        } content: {
            Text(DayWords.clock(now, model.zone))
                .font(.headline.monospacedDigit())
                .foregroundStyle(Palette.ink)
                .accessibilityLabel("Now, \(DayWords.clock(now, model.zone))")
        }
    }

    @ViewBuilder
    private var calendar: some View {
        if let events = model.events.value {
            if let reason = events.unavailable {
                CalendarRow(reason: reason, gutter: gutter, session: session)
            } else {
                ForEach(plan.allDay) { event in allDayRow(event) }
                groups(plan.ahead, isPast: false)
                if let words = DayWords.free(plan, isClear: isClear) { freeRow(words) }
            }
        } else if model.events.problem == nil {
            LoadingDay(gutter: gutter, isSlow: model.events.isSlow)
        }
    }

    private var isClear: Bool {
        let waiting = session.waiting
        return model.isClear(now, waits: waiting.hasLoaded && waiting.problem == nil ? waiting.count : nil)
    }

    /// Nothing is ahead. On a clear day the line ends here, at rest.
    private func freeRow(_ words: String) -> some View {
        DayRow(gutter: gutter) {
            if isClear { EndRail() } else { TrackLines(count: 1).stroke(Palette.line, style: .flow) }
        } content: {
            Text(words).font(.subheadline).foregroundStyle(isClear ? Palette.secondary : Palette.muted)
        }
    }

    /// What is over. In the chat it folds into one row, so that now and what waits stay near the top.
    @ViewBuilder
    private var past: some View {
        if size == .card, plan.pastCount > 1 {
            foldRow("\(plan.pastCount) events are over", id: "past") {
                TrackLines(count: 1).stroke(Palette.line, style: .flow)
            }
            if opened.contains("past") { groups(plan.past, isPast: true) }
        } else {
            groups(plan.past, isPast: true)
        }
    }

    private func allDayRow(_ event: DayEvent) -> some View {
        DayRow(gutter: gutter) {
            MarkRail {
                Circle()
                    .fill(Palette.card)
                    .overlay {
                        Circle().strokeBorder(
                            event.isProposed ? Palette.waiting : Palette.ink,
                            style: StrokeStyle(lineWidth: 2, dash: event.isProposed ? [3, 3] : []))
                    }
                    .frame(width: 13, height: 13)
            }
        } content: {
            opening(event) { TitleAndTime(title: event.name, time: "All day", waits: event.isProposed) }
                .accessibilityLabel("\(event.name), all day\(event.isProposed ? ", proposed, waits for you" : "")")
        }
    }

    /// The words of an event. A proposed one opens the approval it waits for.
    @ViewBuilder
    private func opening(_ event: DayEvent, words: () -> TitleAndTime) -> some View {
        if let intent = event.intentId {
            Button { session.chat.show(ThingRef(.waiting, ["intent": intent])) } label: {
                words().frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityHint("Opens it for you to decide")
        } else {
            words().accessibilityElement(children: .ignore)
        }
    }

    // MARK: Events

    private func groups(_ groups: [DayLayout.Group], isPast: Bool) -> some View {
        ForEach(groups) { group in
            VStack(alignment: .leading, spacing: 0) {
                switch group {
                case .cluster(let cluster): clusterRows(cluster, id: group.id, isPast: isPast)
                case .run(let events): runRows(events, id: group.id, isPast: isPast)
                }
            }
        }
    }

    @ViewBuilder
    private func clusterRows(_ cluster: DayLayout.Cluster, id: String, isPast: Bool) -> some View {
        if cluster.tracks > 1 { fork(cluster.tracks, joins: false) }
        ForEach(cluster.rows) { row in eventRow(row, tracks: cluster.tracks, isPast: isPast) }
        if !cluster.more.isEmpty {
            foldRow("+\(cluster.more.count) at the same time", id: id) {
                TrackLines(count: cluster.tracks).stroke(Palette.line, style: .flow)
            }
            if opened.contains(id) {
                ForEach(cluster.more) { row in eventRow(row, tracks: cluster.tracks, isPast: isPast) }
            }
        }
        if cluster.tracks > 1 { fork(cluster.tracks, joins: true) }
    }

    @ViewBuilder
    private func runRows(_ events: [DayEvent], id: String, isPast: Bool) -> some View {
        if opened.contains(id) {
            ForEach(events) { event in
                let bar = DayLayout.Bar(track: 0, eventId: event.id, reach: 1, begins: true, ends: true)
                eventRow(DayLayout.Row(event: event, bars: [bar], overlaps: []), tracks: 1, isPast: isPast)
            }
            foldRow("Fold these \(events.count)", id: id) {
                TrackLines(count: 1).stroke(Palette.line, style: .flow)
            }
        } else {
            RunRow(
                events: events, time: span(events), isPast: isPast, gutter: gutter, open: { toggle(id) })
        }
    }

    private func fork(_ tracks: Int, joins: Bool) -> some View {
        TrackFork(count: tracks, joins: joins)
            .stroke(Palette.line, style: .flow)
            .frame(width: gutter, height: 18)
            .accessibilityHidden(true)
    }

    private func eventRow(_ row: DayLayout.Row, tracks: Int, isPast: Bool) -> some View {
        DayRow(gutter: gutter) {
            EventRail(tracks: tracks, bars: row.bars, color: isPast ? Palette.line : Palette.ink)
        } content: {
            opening(row.event) {
                TitleAndTime(
                    title: row.event.name, time: DayWords.time(row.event, in: interval, now: now, zone: model.zone),
                    detail: size == .full ? DayWords.range(row.event, in: interval, zone: model.zone) : nil,
                    isQuiet: isPast, waits: row.event.isProposed)
            }
            .accessibilityLabel(DayWords.spoken(row, in: interval, now: now, zone: model.zone))
        }
    }

    private func foldRow<Rail: View>(
        _ title: String, id: String, @ViewBuilder rail: () -> Rail
    ) -> some View {
        DayRow(gutter: gutter, rail: rail) {
            Button { toggle(id) } label: {
                Label(title, systemImage: opened.contains(id) ? "chevron.up" : "chevron.down")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel(title)
            .accessibilityValue(opened.contains(id) ? "Open" : "Folded")
        }
    }

    private var interval: DateInterval {
        model.events.value?.interval ?? DateInterval(start: now, duration: 0)
    }

    /// From when a run begins to when it ends.
    private func span(_ events: [DayEvent]) -> String {
        guard let first = events.first, let last = events.last else { return "" }
        let whole = DayEvent(id: first.id, title: "", start: first.start, end: last.end, isAllDay: false)
        return DayWords.range(whole, in: interval, zone: model.zone)
    }

    private func toggle(_ id: String) {
        withAnimation(Motion.settle(reduceMotion)) {
            if opened.remove(id) == nil { opened.insert(id) }
        }
    }

    // MARK: What is due

    private func dueRows(_ items: [DueItem], words: String) -> some View {
        ForEach(items) { item in
            DueRow(title: item.action, words: words, gutter: gutter) {
                session.chat.show(ThingRef(.bills, ["obligation": String(item.id)]))
            }
        }
    }

    @ViewBuilder
    private var tomorrow: some View {
        let items = model.dueItems(now) { $0 == 1 }
        if !items.isEmpty {
            DayRow(gutter: gutter) {
                TrackLines(count: 1).stroke(Palette.line, style: .flow)
            } content: {
                Text("Tomorrow")
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 8)
                    .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1) }
                    .accessibilityAddTraits(.isHeader)
            }
            dueRows(items, words: "due tomorrow")
        }
    }
}

/// A title with a time on its right, or under it when both don't fit on one line.
struct TitleAndTime: View {
    let title: String
    let time: String
    var detail: String?
    /// The time is the news, as with something late.
    var stressesTime = false
    var isQuiet = false
    /// It is only proposed.
    var waits = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    name
                    Spacer(minLength: 0)
                    when
                }
                VStack(alignment: .leading, spacing: 2) {
                    name
                    when
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let detail, detail != time {
                Text(detail).font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
        .multilineTextAlignment(.leading)
    }

    private var name: some View {
        Text(title).font(.body).foregroundStyle(waits ? Palette.waiting : isQuiet ? Palette.muted : Palette.ink)
    }

    private var when: some View {
        Text(time)
            .font(.subheadline.monospacedDigit().weight(stressesTime ? .semibold : .regular))
            .foregroundStyle(stressesTime ? Palette.ink : Palette.muted)
    }
}

/// Round marks and the words beside them, or under them at the largest text sizes.
private struct MarkedWords<Marks: View, Words: View>: View {
    @ViewBuilder let marks: Marks
    @ViewBuilder let words: Words
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var node: CGFloat = 32

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        layout {
            HStack(spacing: 6) { marks }
            VStack(alignment: .leading, spacing: 2) { words }
                .multilineTextAlignment(.leading)
                .frame(minHeight: node)
        }
    }
}

private struct DoneRow: View {
    let done: String?
    let notRun: String?
    let gutter: CGFloat
    let session: Session

    var body: some View {
        DayRow(gutter: gutter) {
            BranchRail(state: done == nil ? .stopped : .done)
        } content: {
            Button { session.chat.show(ThingRef(.done)) } label: {
                MarkedWords {
                    if done != nil { FlowNode(symbol: "checkmark") }
                    if notRun != nil { FlowNode(symbol: "xmark", state: .stopped) }
                } words: {
                    if let done { Text(done).foregroundStyle(Palette.ink) }
                    if let notRun {
                        Text(notRun)
                            .font(done == nil ? .body : .subheadline)
                            .foregroundStyle(done == nil ? Palette.ink : Palette.secondary)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .topLeading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel([done, notRun].compactMap { $0 }.joined(separator: ", "))
            .accessibilityHint("Opens what eido did")
        }
    }
}

private struct StoppedRow: View {
    let connections: [DayConnection]
    let gutter: CGFloat
    let session: Session

    private var only: DayConnection? { connections.count == 1 ? connections.first : nil }

    var body: some View {
        DayRow(gutter: gutter) {
            BranchRail(state: .stopped)
        } content: {
            Button {
                session.chat.show(ThingRef(.connections, only.map { ["connector": $0.name] } ?? [:]))
            } label: {
                MarkedWords {
                    FlowNode(symbol: "point.3.connected.trianglepath.dotted", state: .stopped)
                } words: {
                    Text(DayWords.stopped(connections)).foregroundStyle(Palette.ink)
                    if let why = only?.stopped {
                        Text(why).font(.subheadline).foregroundStyle(Palette.secondary)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .topLeading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel([DayWords.stopped(connections), only?.stopped].compactMap { $0 }.joined(separator: ", "))
            .accessibilityHint("Opens your connections")
        }
    }
}

/// Why the day's events can't be shown.
private struct CalendarRow: View {
    let reason: String
    let gutter: CGFloat
    let session: Session

    var body: some View {
        DayRow(gutter: gutter) {
            BranchRail(state: .stopped)
        } content: {
            Button {
                session.chat.show(ThingRef(.connections, ["connector": DayModel.calendarConnection]))
            } label: {
                MarkedWords {
                    FlowNode(symbol: "calendar", state: .stopped)
                } words: {
                    Text(reason).foregroundStyle(Palette.ink)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .topLeading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel(reason)
            .accessibilityHint("Opens your connections")
        }
    }
}

private struct WaitingRow: View {
    let count: Int
    let gutter: CGFloat
    let session: Session

    var body: some View {
        DayRow(gutter: gutter) {
            BranchRail(state: .waiting)
        } content: {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 12) {
                    words
                    Spacer(minLength: 0)
                    review
                }
                VStack(alignment: .leading, spacing: 10) {
                    words
                    review
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var words: some View {
        MarkedWords {
            FlowNode(symbol: "tray", state: .waiting)
        } words: {
            Text(DayWords.waiting(count)).font(.title3.weight(.semibold)).foregroundStyle(Palette.ink)
        }
        .accessibilityElement(children: .combine)
    }

    private var review: some View {
        Button("Review") { session.chat.show(ThingRef(.waiting)) }
            .buttonStyle(.primary)
            .accessibilityHint("Opens what waits for you")
    }
}

/// Short events in a row, folded.
private struct RunRow: View {
    let events: [DayEvent]
    let time: String
    let isPast: Bool
    let gutter: CGFloat
    let open: () -> Void

    var body: some View {
        DayRow(gutter: gutter) {
            RunRail(events: events, color: isPast ? Palette.line : Palette.ink)
        } content: {
            Button(action: open) {
                TitleAndTime(
                    title: "\(events.count) back to back", time: time,
                    detail: events.map(\.name).joined(separator: ", "), isQuiet: isPast)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel("\(events.count) back to back, \(time), \(DayWords.list(events.map(\.name)))")
            .accessibilityValue("Folded")
        }
    }
}

private struct DueRow: View {
    let title: String
    let words: String
    var isLate = false
    let gutter: CGFloat
    let open: () -> Void

    var body: some View {
        DayRow(gutter: gutter) {
            MarkRail { DueDiamond() }
        } content: {
            Button(action: open) {
                TitleAndTime(title: title, time: words, stressesTime: isLate)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityLabel("\(title), \(words)")
            .accessibilityHint("Opens it in Bills and dates")
        }
    }
}

/// What is late: by name when it is one thing, else as a count. It is stressed in ink, because orange on
/// the day means an approval that waits.
private struct LateRow: View {
    let items: [DueItem]
    let today: DueDay?
    let gutter: CGFloat
    let session: Session

    var body: some View {
        if let today, let first = items.first {
            if items.count == 1 {
                DueRow(
                    title: first.action, words: DayWords.due(first.day, today: today), isLate: true, gutter: gutter
                ) { session.chat.show(ThingRef(.bills, ["obligation": String(first.id)])) }
            } else {
                DueRow(title: "\(items.count) are late", words: "Bills and dates", gutter: gutter) {
                    session.chat.show(ThingRef(.bills))
                }
            }
        }
    }
}
