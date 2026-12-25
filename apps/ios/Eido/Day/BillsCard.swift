import SwiftUI

/// What is due: one line with a diamond for each day, then a row for each thing.
struct BillsCard: View {
    let session: Session
    let obligation: String?
    @State private var model: BillsModel
    @State private var opened: Set<Int>
    @State private var showsAll = false

    /// Rows shown before "Show more".
    private static let folded = 8

    init(session: Session, obligation: String?) {
        self.session = session
        self.obligation = obligation
        _model = State(initialValue: BillsModel(
            core: session.core, obligation: obligation, changed: { [weak session] in session?.changed() },
            refused: session.refused))
        let chosen: [Int] = [obligation.flatMap { Int($0) }].compactMap { $0 }
        _opened = State(initialValue: Set(chosen))
    }

    private var today: DueDay? { DueDay(Date(), in: .current) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let chosen = model.chosen {
                Loaded(loader: chosen, others: [model.list], rows: 1) { _ in
                    chosenRow
                    if let list = model.list.value {
                        listed(isCut: list.isCut)
                    } else if model.list.problem == nil {
                        LoadingRows(count: 3, isSlow: model.list.isSlow)
                    }
                }
                .reads(chosen, in: session)
            } else {
                Loaded(loader: model.list, rows: 4) { list in listed(isCut: list.isCut) }
            }
        }
        .settles(on: opened)
        .settles(on: showsAll)
        .frame(maxWidth: .infinity, alignment: .leading)
        .reads(model.list, in: session)
    }

    @ViewBuilder
    private var chosenRow: some View {
        if let item = model.chosenItem, let today {
            row(item, today)
            Rectangle().fill(Palette.border).frame(height: 1)
        } else if model.isChosenMissing {
            Text("That one is no longer here.").font(.subheadline).foregroundStyle(Palette.muted)
        }
    }

    @ViewBuilder
    private func listed(isCut: Bool) -> some View {
        let rows = model.rows
        if let today {
            if rows.isEmpty {
                EmptyNote(text: model.chosenItem == nil ? "Nothing is due." : "Nothing else is due.", isDone: true)
            } else {
                line(rows, today)
                ThingRows {
                    ForEach(showsAll ? rows : Array(rows.prefix(Self.folded))) { item in row(item, today) }
                }
                if rows.count > Self.folded {
                    Button(showsAll ? "Show less" : "Show \(rows.count - Self.folded) more") { showsAll.toggle() }
                        .buttonStyle(.quiet)
                }
                if isCut {
                    Text("There are more than fit here.").font(.footnote).foregroundStyle(Palette.muted)
                }
            }
        }
    }

    @ViewBuilder
    private func line(_ rows: [DueItem], _ today: DueDay) -> some View {
        let dated = rows.compactMap { item in item.day.map { (day: $0, isSettled: isSettled(item)) } }
        if let line = DueSpan.line(dated, today: today) { DueLine(line: line, today: today) }
    }

    private func isSettled(_ item: DueItem) -> Bool {
        if case .done? = model.mark(item) { true } else { false }
    }

    private func row(_ item: DueItem, _ today: DueDay) -> some View {
        BillRow(
            item: item, today: today, model: model, session: session, isOpen: opened.contains(item.id),
            toggle: { if opened.remove(item.id) == nil { opened.insert(item.id) } })
    }
}

/// The days things are due on, as diamonds along one line, with today marked.
private struct DueLine: View {
    let line: DueSpan.Line
    let today: DueDay

    private static let mark: CGFloat = 17

    var body: some View {
        VStack(spacing: 4) {
            GeometryReader { area in
                let width = max(area.size.width - Self.mark, 0)
                ZStack(alignment: .leading) {
                    FlowLine(state: .done, axis: .horizontal)
                    Circle()
                        .fill(Palette.ink)
                        .frame(width: 7, height: 7)
                        .frame(width: Self.mark)
                        .offset(x: width * CGFloat(line.today))
                    ForEach(line.marks, id: \.day) { mark in
                        DueDiamond(isSettled: mark.isSettled, color: mark.day < today ? Palette.stopped : Palette.waiting)
                            .offset(x: width * CGFloat(mark.position))
                    }
                }
                .frame(maxHeight: .infinity)
            }
            .frame(height: 24)
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(name(line.first))
                Spacer(minLength: 0)
                if line.last > line.first { Text(name(line.last)) }
            }
            .font(.footnote)
            .foregroundStyle(Palette.muted)
        }
        // The rows below say the same in words.
        .accessibilityHidden(true)
    }

    private func name(_ day: DueDay) -> String { day == today ? "Today" : day.text(today: today) }
}

/// One thing that is due: what, who and when, and what to do about it.
private struct BillRow: View {
    let item: DueItem
    let today: DueDay
    let model: BillsModel
    let session: Session
    let isOpen: Bool
    let toggle: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    private var mark: BillsModel.Mark? { model.mark(item) }
    private var isLate: Bool { mark == nil && (item.day.map { $0 < today } ?? false) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let stacks = typeSize.isAccessibilitySize || needsRoom
            let row = stacks
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 12))
            let side = stacks
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
            row {
                summary
                side {
                    amount
                    actions
                }
                .padding(.bottom, stacks ? 8 : 0)
            }
            if let problem { ProblemNote(text: problem).padding(.bottom, 8) }
            if isOpen { details }
        }
    }

    /// What it asks for, as its document says it.
    @ViewBuilder
    private var amount: some View {
        if let amount = DayWords.amount(item) {
            Text(verbatim: amount).font(.body.weight(.medium).monospacedDigit()).foregroundStyle(Palette.ink)
        }
    }

    /// The payment eido found, and what was answered to it, take a line of their own.
    private var needsRoom: Bool {
        switch mark {
        case nil, .failed?: hint != nil
        case .notPaid?: true
        default: false
        }
    }

    private var hint: PaidHint? { model.hint(item) }

    private var summary: some View {
        ThingRow(
            title: item.action, detail: detail, detailColor: isLate ? Palette.stopped : Palette.muted,
            opens: !isOpen, spokenState: isOpen ? "Open" : nil, action: toggle
        ) {
            StateDot(state: isSettled ? .done : isLate ? .stopped : .waiting)
        }
    }

    private var isSettled: Bool {
        switch mark {
        case .done?, .undoing?, .dismissed?: true
        default: false
        }
    }

    private var detail: String {
        let who = item.party ?? item.entity.name
        let when: String
        switch mark {
        case .done?, .undoing?: when = item.isPayment ? "marked as paid" : "marked done in eido"
        case .dismissed?: when = "dismissed"
        default: when = DayWords.due(item.day, today: today)
        }
        return "\(who), \(when)"
    }

    @ViewBuilder
    private var actions: some View {
        switch mark {
        case .done?:
            Button("Undo") { Task { await model.undo(item) } }
                .buttonStyle(.quiet)
                .accessibilityLabel("Undo: \(item.action)")
        case .dismissed?:
            EmptyView()
        case .notPaid?:
            VStack(alignment: .leading, spacing: 4) {
                Text("Kept open as not paid.").font(.subheadline).foregroundStyle(Palette.muted)
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    settleOpen
                    Button("Undo") { model.undoNotPaid(item) }
                        .buttonStyle(.quiet)
                        .accessibilityLabel("Undo not paid: \(item.action)")
                }
            }
        case .saving?, .undoing?:
            ProgressView().frame(minWidth: 44, minHeight: 44).accessibilityLabel("Saving")
        case .failed?, nil:
            if let hint {
                VStack(alignment: .leading, spacing: 8) {
                    Text(DayWords.looksPaid(hint, today: today)).font(.subheadline).foregroundStyle(Palette.secondary)
                    RowOrStack(spacing: 8, stackSpacing: 8) {
                        settle("Mark as paid", "Mark as paid")
                        Button("Not paid") { model.sayNotPaid(item) }
                            .buttonStyle(.quiet)
                            .accessibilityLabel("Not paid: \(item.action)")
                    }
                }
            } else {
                settleOpen
            }
        }
    }

    @ViewBuilder
    private var settleOpen: some View {
        if item.isPayment { settle("Paid", "Mark as paid") } else { settle("Done", "Mark as done") }
    }

    private func settle(_ title: String, _ spoken: String) -> some View {
        Button(title) { Task { await model.settle(item) } }
            .buttonStyle(.outline)
            .accessibilityLabel("\(spoken): \(item.action)")
    }

    private var problem: String? {
        switch mark {
        case .failed(let problem)?: problem.message
        case .done(let problem?)?: problem.message
        default: nil
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let day = item.day { fact("Due", day.title()) }
            if item.party != nil { fact("For", item.entity.name) }
            Button {
                session.chat.show(ThingRef(.document, ["id": item.source.documentId]))
            } label: {
                Label(sourceTitle, systemImage: "doc.text").multilineTextAlignment(.leading)
            }
            .buttonStyle(.outline)
            .accessibilityHint("Opens where this is from")
        }
        .padding(.leading, 25)
        .padding(.bottom, 14)
    }

    private var sourceTitle: String {
        guard let title = item.source.title, !title.isEmpty else { return "Where this is from" }
        return title
    }

    private func fact(_ name: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(name).font(.footnote).foregroundStyle(Palette.muted)
            Text(value).foregroundStyle(Palette.ink)
        }
        .accessibilityElement(children: .combine)
    }
}
