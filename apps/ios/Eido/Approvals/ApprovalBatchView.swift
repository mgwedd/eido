import SwiftUI

/// Approving several over the chat: choose them, read each one in full, then one Face ID for all, or one tap when that is enough for each.
struct BatchScreen: View {
    let session: Session
    @State private var model: ApprovalBatchModel
    @State private var names = ApprovalNames()
    @State private var reading: ApprovalReading?
    @Environment(\.dismiss) private var dismiss

    init(session: Session) {
        self.session = session
        _model = State(initialValue: ApprovalBatchModel(session: session))
    }

    private var items: [WaitingItem] { WaitingQueue.ordered(session.waiting.items) }

    var body: some View {
        NavigationStack {
            ScrollViewReader { scroll in
                ReadingPage(place: "\(place) \(reading?.id ?? "")") {
                    page
                } foot: {
                    foot
                }
                .onChange(of: model.renewed) { _, id in if let id { scroll.scrollTo(id, anchor: .top) } }
            }
            .onChange(of: stopText) { _, text in
                if let text { AccessibilityNotification.Announcement(text).post() }
            }
            .background(Palette.background)
            .demoMark(session.isDemo)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close", systemImage: "xmark") { dismiss() }.disabled(isSigning)
                }
            }
        }
        .sensoryFeedback(trigger: model.phase) { _, phase in phase.feedback }
        .onChange(of: model.phase) { _, phase in announce(phase) }
        .onDisappear { if case .done = model.phase { session.decided() } }
        .task { names.todos = (try? await ApprovalReads.todos(items.compactMap(\.thingsTodoId), core: session.core)) ?? [:] }
    }

    private var isSigning: Bool { if case .signing = model.phase { true } else { false } }

    /// Nothing is left to choose from, as far as the last answer goes.
    private var isEmpty: Bool {
        model.phase == .choosing && items.isEmpty && session.waiting.hasLoaded && session.waiting.problem == nil
    }

    private func announce(_ phase: ApprovalBatchModel.Phase) {
        switch phase {
        case .done(_, let results): AccessibilityNotification.Announcement(BatchRules.summary(results)).post()
        case .stopped(let text): AccessibilityNotification.Announcement(text).post()
        case .choosing, .preparing, .reading, .signing: break
        }
    }

    /// Changes when another page comes, so each starts from its top.
    private var place: String {
        switch model.phase {
        case .choosing, .preparing: "choose"
        case .reading, .signing: "read"
        case .done: "done"
        case .stopped: "stopped"
        }
    }

    private var title: String {
        switch model.phase {
        case .choosing, .preparing: "Approve several"
        case .reading(let reads), .signing(let reads):
            reads.count == 1 ? "Approve this one?" : "Approve these \(reads.count)?"
        case .done: "Approved"
        case .stopped: "Look at this"
        }
    }

    // MARK: - Pages

    @ViewBuilder
    private var page: some View {
        if let reading {
            ApprovalReader(reading: reading) { self.reading = nil }
        } else {
            switch model.phase {
            case .choosing, .preparing: if isEmpty { NothingWaits() } else { choosing }
            case .reading(let reads), .signing(let reads): list(reads)
            case .done(let reads, let results): done(reads, results)
            case .stopped(let text): EndingNote(text: text, state: .stopped, isProblem: true)
            }
        }
    }

    private var choosing: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Choose \(BatchRules.least) to \(BatchRules.most)").foregroundStyle(Palette.muted)
            ThingRows {
                ForEach(items) { item in choice(item) }
            }
            RowOrStack { chooseAll }
        }
        .disabled(model.phase == .preparing)
    }

    @ViewBuilder
    private var chooseAll: some View {
        Button("Choose all") { model.choose(BatchRules.all(items, todos: names.todos)) }.buttonStyle(.outline)
        Button("Choose none") { model.choose([]) }
            .buttonStyle(.outline)
            .disabled(model.selection(in: items).isEmpty)
    }

    private func choice(_ item: WaitingItem) -> some View {
        let todo = item.thingsTodoId.flatMap { names.todos[$0] }
        let isChosen = model.chosen.contains(item.id)
        let isEligible = item.batchEligible == true
        let read = session.waiting.readNames[item.id]
        let detail = WaitingQueue.detail(item, todo: todo, read: read, now: Date())
        return ThingRow(
            title: WaitingQueue.name(item, todo: todo, read: read),
            detail: isEligible ? detail : BatchRules.alone(item),
            spokenState: isEligible ? (isChosen ? "Chosen" : "Not chosen") : nil,
            action: isEligible ? { model.toggle(item, in: items) } : nil,
            leading: {
                Image(systemName: isChosen ? "checkmark.circle.fill" : isEligible ? "circle" : "minus.circle")
                    .font(.title3)
                    .foregroundStyle(isChosen ? Palette.ink : Palette.muted)
                    .accessibilityHidden(true)
            })
            .disabled(isEligible && !model.canChoose(item, in: items))
    }

    /// Each one with every field, as its own approval shows it.
    private func list(_ reads: [ApprovalBatchModel.Read]) -> some View {
        VStack(alignment: .leading, spacing: 30) {
            ForEach(Array(reads.enumerated()), id: \.element.id) { index, item in
                VStack(alignment: .leading, spacing: 14) {
                    Text("\(index + 1) of \(reads.count)")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Palette.waiting)
                    if item.id == model.renewed {
                        Text("Changed. This is how it is now.").foregroundStyle(Palette.waiting)
                    }
                    if let settled = settled(item) { Text(verbatim: settled).foregroundStyle(Palette.ink) }
                    ApprovalBody(
                        content: item.content, names: names, state: .waiting, calendar: .mac(session), read: open(item))
                    ApprovalFactsView(facts: item.facts, read: open(item))
                    ApprovalNotesView(facts: item.facts)
                    ApprovalOrigin(approval: item.approval, waited: nil, session: session)
                }
                .padding(16)
                .overlay {
                    RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.waiting, style: .flowWaiting)
                }
            }
        }
    }

    /// Two of them can each have a text of the same name.
    private func open(_ item: ApprovalBatchModel.Read) -> (ApprovalReading) -> Void {
        return { long in
            reading = ApprovalReading(id: "\(item.id) \(long.id)", title: long.title, text: long.text)
        }
    }

    private func settled(_ item: ApprovalBatchModel.Read) -> String? {
        item.content.todoId.flatMap { names.todos[$0]?.settled }
    }

    private func done(_ reads: [ApprovalBatchModel.Read], _ results: [BatchResult]) -> some View {
        let state = ApprovalBatchModel.Phase.state(results)
        let isLast = state == .done && session.waiting.left(after: results.map(\.intentId)) == 0
        return VStack(alignment: .leading, spacing: 18) {
            EndingNote(
                text: BatchRules.summary(results), state: state, isRunning: ApprovalBatchModel.Phase.isRunning(results),
                isDrawn: true, isLast: isLast)
            if !model.left.isEmpty {
                Text(verbatim: "Still waiting: \(model.left.map { name($0.content) }.joined(separator: ", ")).")
                    .foregroundStyle(Palette.ink)
            }
            ThingRows {
                ForEach(results) { result in
                    let content = reads.first { $0.id == result.intentId }?.content
                    ThingRow(
                        title: name(content), detail: result.text(kind: content?.kind ?? ""),
                        detailColor: result.state == .stopped ? Palette.stopped : Palette.muted,
                        spokenState: result.isRunning ? "Still running" : result.state.spoken,
                        leading: { StateDot(state: result.state, isOpen: result.isRunning) })
                }
            }
        }
        .settles(on: isLast)
    }

    /// Its own title, else what Things calls the to-do, else what it does.
    private func name(_ content: ApprovalContent?) -> String {
        guard let content else { return "" }
        if let title = content.fields.first(where: { $0.id == "title" })?.value { return title }
        if let id = content.todoId, let title = names.todos[id]?.title, !title.isEmpty {
            return ApprovalText.line(title)
        }
        return content.title
    }

    // MARK: - The foot

    private var foot: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let stopText { Text(verbatim: stopText).foregroundStyle(Palette.stopped) }
            if let notice = model.notice {
                Text(verbatim: notice).foregroundStyle(Palette.stopped)
            }
            switch model.phase {
            case .choosing, .preparing: if isEmpty { back(.primary) } else { readButton }
            case .reading, .signing:
                ForEach(model.going.filter { $0.content.reach != nil }) { read in
                    ApprovalReach(text: read.content.reach)
                }
                approveButtons
            case .done(_, let results):
                if results.contains(where: { $0.state == .stopped }) {
                    activity(.primary)
                    back(.outline)
                } else {
                    back(.primary)
                    if results.contains(where: \.isRunning) { activity(.quiet) }
                }
            case .stopped(let text):
                // With no answer, what happened has to be looked up before trying again.
                let isUnclear = text == BatchRules.unconfirmed
                if isUnclear { activity(.primary) }
                Button("Back to the list") { model.restart() }
                    .buttonStyle(EidoButtonStyle(weight: isUnclear ? .outline : .primary, wide: true))
                if !isUnclear { activity(.quiet) }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.background)
        .overlay(alignment: .top) {
            Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
        }
    }

    private var readButton: some View {
        Button { Task { await read() } } label: {
            if model.phase == .preparing {
                HStack(spacing: 8) { ProgressView(); Text("Reading them") }
            } else {
                Text("Read \(model.selection(in: items).count) and approve")
            }
        }
        .buttonStyle(.primaryWide)
        .disabled(!model.canRead(items))
    }

    private func read() async {
        await model.read(items)
        await findNames()
    }

    private func look() async {
        await model.look()
        await findNames()
    }

    private func findNames() async {
        if case .reading(let reads) = model.phase {
            for item in reads { session.waiting.remember(item.approval) }
            var found = await ApprovalReads.names(
                for: reads.map(\.content), documentIds: reads.flatMap(\.approval.prepared.documentIds), core: session.core)
            found.todos.merge(names.todos) { fresh, _ in fresh }
            names = found
        }
    }

    private var approveButtons: some View {
        RowOrStack(stackAlignment: .center, lastOnTop: true) {
            backButton
            lookButton
            approveButton
        }
    }

    private var backButton: some View {
        Button("Choose again") { model.backToChoosing() }.buttonStyle(.outline).disabled(isSigning)
    }

    @ViewBuilder
    private var lookButton: some View {
        if model.stop?.look != nil {
            Button("Look at it") { Task { await look() } }.buttonStyle(.outline).disabled(isSigning)
        }
    }

    /// "Order rope changed, so nothing was approved yet."
    private var stopText: String? {
        guard let stop = model.stop, case .reading(let reads) = model.phase,
              let read = reads.first(where: { $0.id == stop.id }) else { return nil }
        return BatchRules.stopped(name(read.content), stop.why)
    }

    private var approveText: String {
        let count = model.going.count
        guard model.stop != nil else { return count == 1 ? "Approve" : "Approve all" }
        return count == 1 ? "Approve the other one" : "Approve the other \(count)"
    }

    @ViewBuilder
    private var approveButton: some View {
        if !model.going.isEmpty { approveOthers }
    }

    private var approveOthers: some View {
        Button { Task { await model.approve() } } label: {
            HStack(spacing: 8) {
                if isSigning {
                    ProgressView()
                } else if model.needsFace {
                    Image(systemName: Biometry.here.symbol).accessibilityHidden(true)
                }
                Text(approveText)
            }
        }
        .buttonStyle(.primaryWide)
        .disabled(!model.canApprove)
        .accessibilityHint(model.needsFace ? "Asks for \(Biometry.here.name) once" : "")
    }

    private func back(_ weight: EidoButtonStyle.Weight) -> some View {
        Button("Back to the chat") { dismiss() }.buttonStyle(EidoButtonStyle(weight: weight, wide: true))
    }

    private func activity(_ weight: EidoButtonStyle.Weight) -> some View {
        Button("Open What eido did") {
            dismiss()
            session.chat.open(ThingRef(.done))
        }
        .buttonStyle(EidoButtonStyle(weight: weight, wide: true))
    }
}
