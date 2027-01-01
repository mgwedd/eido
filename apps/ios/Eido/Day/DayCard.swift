import SwiftUI

/// The owner's day: one line, and the morning brief under it.
struct DayCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: DayModel
    @State private var notices: DayNoticesModel

    init(session: Session, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: DayModel(core: session.core, gate: session.gate, refused: session.refused))
        _notices = State(initialValue: DayNoticesModel(session: session))
    }

    var body: some View {
        Group {
            switch size {
            case .card: content
            case .full: ScrollView { content.padding(20) }.pullsToRead { await refresh() }
            }
        }
        .reads(model.events, in: session)
        .reads(model.due, in: session)
        .reads(model.brief, in: session)
        .reads(model.connections, in: session)
        .reads(model.done, in: session)
        .reads(model.notRun, in: session)
        .readsNotices(notices, in: session)
    }

    private var content: some View {
        TimelineView(.everyMinute) { context in
            let trouble = model.trouble(waiting: session.waiting.problem)
            VStack(alignment: .leading, spacing: 18) {
                if let trouble {
                    TroubleNote(trouble: trouble, isReading: model.isReading, again: { Task { await refresh() } })
                }
                // With nothing read at all the line would hold only the time.
                if trouble == nil || model.answers > 0 || session.waiting.hasLoaded {
                    DayLine(model: model, session: session, size: size, now: context.date)
                }
                if notices.isAny { DayNotices(model: notices, session: session) }
                if let brief = model.brief.value ?? nil, let today = model.today(context.date) {
                    BriefSection(brief: brief, today: today, model: model, session: session)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .settles(on: [model.answers, session.waiting.count, trouble == nil ? 0 : 1])
            .thingTitle(model.today(context.date)?.title())
            .onChange(of: context.date) { _, date in model.tick(date) }
        }
    }

    private func refresh() async {
        let day = model
        async let isRead: Void = day.refresh()
        await session.waiting.refresh()
        await isRead
    }
}

/// The morning brief, folded to its first lines.
private struct BriefSection: View {
    let brief: MorningBrief
    let today: DueDay
    let model: DayModel
    let session: Session
    @State private var isOpen = false

    private static let folded = 3

    var body: some View {
        let main = brief.mainLines
        let later = brief.laterLines
        let hidden = main.count + later.count - min(main.count, Self.folded)
        VStack(alignment: .leading, spacing: 4) {
            header
            if main.isEmpty && later.isEmpty {
                Text(brief.coverageLine.isEmpty ? "Nothing in it today." : brief.coverageLine)
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            } else {
                rows(isOpen ? main : Array(main.prefix(Self.folded)))
                if isOpen {
                    if !later.isEmpty {
                        Text("Can wait")
                            .font(.footnote)
                            .foregroundStyle(Palette.muted)
                            .padding(.top, 8)
                            .accessibilityAddTraits(.isHeader)
                        rows(later)
                    }
                    if !brief.coverageLine.isEmpty {
                        Text(brief.coverageLine).font(.footnote).foregroundStyle(Palette.muted).padding(.top, 8)
                    }
                }
                if hidden > 0 {
                    Button { isOpen.toggle() } label: {
                        Text(isOpen ? "Show less" : "Show \(hidden) more")
                            .font(.subheadline)
                            .foregroundStyle(Palette.muted)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.press)
                }
            }
        }
        .settles(on: isOpen)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            Rectangle().fill(Palette.border).frame(height: 1)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    name
                    Spacer(minLength: 0)
                    made
                }
                VStack(alignment: .leading, spacing: 2) {
                    name
                    made
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        }
    }

    private var name: some View { Text("Morning brief").font(.headline).foregroundStyle(Palette.ink) }

    @ViewBuilder
    private var made: some View {
        if let time = brief.madeAt(today: today, zone: model.zone) {
            Text(time).font(.footnote).foregroundStyle(Palette.muted)
        }
    }

    private func rows(_ lines: [BriefLine]) -> some View {
        ThingRows {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                BriefRow(line: line, text: MorningBrief.text(line, today: today), model: model, session: session)
            }
        }
    }
}

private struct BriefRow: View {
    let line: BriefLine
    let text: String
    let model: DayModel
    let session: Session

    private var target: MorningBrief.Target? { MorningBrief.target(line) }

    private var confirmation: DayModel.Confirmation? {
        if case .confirm(let extraction)? = target { model.confirmations[extraction] } else { nil }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                if let target {
                    Button { open(target) } label: { words }
                        .buttonStyle(.press)
                        .disabled(confirmation == .opening)
                        .accessibilityHint(hint(target))
                } else {
                    words
                }
                if let source = line.source {
                    Button {
                        session.chat.show(ThingRef(.document, ["id": source.documentId]))
                    } label: {
                        // Quieter than the line it belongs to, and flush with the edge of the card.
                        Image(systemName: "doc.text")
                            .font(.subheadline)
                            .foregroundStyle(Palette.muted)
                            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.press)
                    .accessibilityLabel("Where this is from")
                }
            }
            if let message = confirmation?.message {
                Group {
                    if confirmation == .failed {
                        ProblemNote(text: message)
                    } else {
                        Text(message).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                .padding(.bottom, 8)
            }
        }
    }

    private var words: some View {
        Text(text)
            .foregroundStyle(Palette.ink)
            .multilineTextAlignment(.leading)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
    }

    private func hint(_ target: MorningBrief.Target) -> String {
        switch target {
        case .bill, .bills: "Opens Bills and dates"
        case .replies: "Opens the replies you owe"
        case .confirm: "Opens what to confirm"
        }
    }

    private func open(_ target: MorningBrief.Target) {
        switch target {
        case .bill(let id): session.chat.show(ThingRef(.bills, ["obligation": id]))
        case .bills: session.chat.show(ThingRef(.bills))
        case .replies: session.chat.show(ThingRef(.replies))
        case .confirm(let extraction):
            Task {
                guard let intent = await model.openConfirmation(extraction) else { return }
                session.changed()
                session.chat.show(ThingRef(.waiting, ["intent": intent]))
            }
        }
    }
}
