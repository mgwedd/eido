import SwiftUI

/// Approvals over the chat, one at a time: the one that was opened, then the next that waits.
struct ApprovalScreen: View {
    let session: Session
    @State private var intent: String

    init(session: Session, intent: String) {
        self.session = session
        _intent = State(initialValue: intent)
    }

    var body: some View {
        ApprovalPane(session: session, intent: intent, open: { intent = $0 }).id(intent)
    }
}

/// One approval at full size: all that would happen, above the buttons that decide it.
private struct ApprovalPane: View {
    let session: Session
    let open: (String) -> Void
    @State private var model: ApprovalModel
    @State private var names = ApprovalNames()
    @State private var reading: ApprovalReading?
    @State private var isTurningDown = false
    @State private var isEditing = false
    /// Where to go after this one, kept while this one was still in the list.
    @State private var upcoming: String?
    @State private var wasListed = false
    /// The list held this one once, so a list without it is one that was read after the decision.
    @State private var wasSeen = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(session: Session, intent: String, open: @escaping (String) -> Void) {
        self.session = session
        self.open = open
        _model = State(initialValue: ApprovalModel(intentId: intent, session: session))
    }

    private var item: WaitingItem? { session.waiting.items.first { $0.id == model.intentId } }

    /// The next proposal that still waits, or nil when this is the last.
    private var next: String? {
        let items = session.waiting.items
        if items.contains(where: { $0.id == model.intentId }) {
            return WaitingQueue.next(after: model.intentId, in: items)
        }
        if let upcoming, items.contains(where: { $0.id == upcoming }) { return upcoming }
        return WaitingQueue.ordered(items).first?.id
    }

    /// How many still wait after this one, once it is decided and the list came back without it.
    private var left: Int? { model.step.isOver && wasSeen ? session.waiting.left(after: [model.intentId]) : nil }

    /// The to-do is already settled in Things, so turning this down comes first. A finished to-do
    /// can still be changed, unless Things no longer has it.
    private var settled: String? {
        guard let id = model.content?.todoId, let todo = names.todos[id], let settled = todo.settled else { return nil }
        return model.content?.kind == "things.update_todo" && todo.status != "gone" ? nil : settled
    }

    private var state: FlowState {
        switch model.step {
        case .decided(let outcome): outcome.state
        case .unconfirmed: .stopped
        default: .waiting
        }
    }

    /// What was approved and still runs has not arrived, so nothing is seen to arrive.
    private var isStillRunning: Bool {
        if case .decided(let outcome) = model.step { outcome.isRunning } else { false }
    }

    /// Only what comes after a decision moves into place. What can be approved is there at once.
    private var settling: Animation? { model.step.isOver ? Motion.settle(reduceMotion) : nil }

    var body: some View {
        // Another payload, or the reader, starts from its top.
        ReadingPage(place: "\(model.version) \(reading?.id ?? "")") {
            page
        } foot: {
            ApprovalBar(
                model: model, session: session, next: next, left: left, turnDownFirst: settled != nil,
                turnDown: { isTurningDown = true }, edit: { isEditing = true }, open: open, close: { dismiss() })
                .animation(settling, value: model.step.isOver)
                .animation(settling, value: left)
        }
        .toolbar {
            if canSkip, let next {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Skip") { open(next) }
                        .disabled(!model.isPressable)
                        .accessibilityHint("Leaves this one waiting")
                }
            }
        }
        .thingTitle(title)
        .task { await model.open() }
        .task(id: model.version) {
            if let approval = model.approval { session.waiting.remember(approval) }
            guard let content = model.content else { return }
            names = await ApprovalReads.names(
                for: [content], documentIds: model.approval?.prepared.documentIds ?? [], core: session.core)
        }
        .onChange(of: session.waiting.items, initial: true) { _, items in follow(items) }
        // What left the list behind the edit form is noticed once the form is gone.
        .onChange(of: isEditing) { _, editing in if !editing { follow(session.waiting.items) } }
        .onChange(of: model.version) { reading = nil }
        .onChange(of: model.notice) { _, notice in if let notice { say(notice.text) } }
        .onChange(of: model.step) { _, step in announce(step) }
        .sensoryFeedback(trigger: model.step) { before, step in step.feedback(after: before) }
        .sheet(isPresented: $isTurningDown) {
            TurnDownSheet { reason in
                isTurningDown = false
                Task { await model.turnDown(reason) }
            }
            .demoMark(session.isDemo)
        }
        .sheet(isPresented: $isEditing) { editor }
    }

    private var title: String? {
        if case .decided(let outcome) = model.step { return outcome.title }
        return (model.approval?.kind ?? item?.kind).map(ApprovalWords.question)
    }

    private var canSkip: Bool {
        guard model.work == nil else { return false }
        switch model.step {
        case .ready, .blocked: return true
        default: return false
        }
    }

    // MARK: - The page

    @ViewBuilder
    private var page: some View {
        if let reading {
            ApprovalReader(reading: reading) { self.reading = nil }
        } else if case .gone = model.step {
            // It no longer waits, and the foot says so.
            EmptyView()
        } else if let approval = model.approval {
            if model.isConfirm, model.step == .ready {
                ConfirmFieldView(
                    session: session, approval: approval, onDone: { model.confirmed() },
                    readAgain: { Task { await model.reload() } })
            } else if let content = model.content {
                whole(approval, content)
            } else if case .blocked = model.step {
                raw(approval)
            }
        } else if case .loading = model.step {
            LoadingNote(isSlow: model.isSlow)
        }
    }

    private func whole(_ approval: CheckedApproval, _ content: ApprovalContent) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            flag(approval)
            if let routine = approval.prepared.routine { from(routine) }
            if let settled {
                Text("\(settled). Turning this down clears it and changes nothing.")
                    .foregroundStyle(Palette.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            ApprovalBody(
                content: content, names: names.unless(model.facts), state: state, calendar: .mac(session),
                original: model.original
            ) { reading = $0 }
                .environment(\.flowIsDrawn, !isStillRunning)
            if let sort = model.sort {
                ApprovalSortView(loader: sort) { group in Task { await model.moreSenders(group: group) } }
                    .id(model.version)
            }
            if let facts = model.facts { ApprovalFactsView(facts: facts) { reading = $0 } }
            if let line = ApprovalLapse.line(approval.prepared.lapsesAt, clock: .device) {
                Text(verbatim: line).font(.subheadline).foregroundStyle(Palette.muted)
            }
            ApprovalOrigin(approval: approval, waited: waited, session: session)
        }
    }

    /// Which routine it is from, and what is to know of its last one.
    private func from(_ routine: IntentRoutine) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(routine.line) { session.chat.show(ThingRef(.routines)) }.buttonStyle(.quiet)
            if let since = routine.sinceLast(now: Date()) {
                Text(verbatim: since).font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A payload that can't be laid out is still named, so turning it down is an informed choice.
    private func raw(_ approval: CheckedApproval) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            Text(verbatim: ApprovalWords.describe(approval.kind)).font(.title3.weight(.semibold)).foregroundStyle(Palette.ink)
            flag(approval)
            ApprovalLongText(
                reading: ApprovalReading(
                    id: "raw", title: "As it was sent", text: ApprovalText.visible(approval.prepared.payload))
            ) { reading = $0 }
            ApprovalOrigin(approval: approval, waited: waited, session: session)
        }
    }

    @ViewBuilder
    private func flag(_ approval: CheckedApproval) -> some View {
        if let injection = approval.prepared.injection ?? item?.injection { ApprovalFlag(reasons: injection.reasons) }
    }

    private var waited: String? {
        guard model.step == .ready, let item else { return nil }
        return WaitingQueue.waited(since: item.createdAt, now: Date())
    }

    @ViewBuilder
    private var editor: some View {
        if let approval = model.approval {
            ApprovalEditor(session: session, approval: approval) { fresh in
                isEditing = false
                wasListed = false
                wasSeen = false
                model.edited(fresh)
            }
        }
    }

    // MARK: - Following the list

    private func follow(_ items: [WaitingItem]) {
        if items.contains(where: { $0.id == model.intentId }) {
            wasListed = true
            wasSeen = true
            upcoming = WaitingQueue.next(after: model.intentId, in: items)
        } else if wasListed, session.waiting.problem == nil, !isEditing, !model.isConfirm {
            wasListed = false
            // It left the list while it was being read, so ask the gate what became of it.
            Task { await model.recheck() }
        }
    }

    private func announce(_ step: ApprovalModel.Step) {
        switch step {
        case .decided(let outcome):
            session.decided()
            say(outcome.text)
        case .gone(let problem), .blocked(let problem): say(problem.message)
        case .unconfirmed(let text): say(text)
        case .loading, .ready: break
        }
    }

    private func say(_ text: String) { AccessibilityNotification.Announcement(AttributedString(text)).post() }
}

/// What a proposal would do, in the shape that fits it. Every value of its payload is in here.
struct ApprovalBody: View {
    let content: ApprovalContent
    let names: ApprovalNames
    let state: FlowState
    let calendar: ApprovalCalendar
    /// The email that the message answers or passes on.
    var original: Loader<ApprovalReads.Original>?
    let read: (ApprovalReading) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if let headline = content.headline {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: content.heading).font(.subheadline).foregroundStyle(Palette.muted)
                    Text(verbatim: headline)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                }
                .multilineTextAlignment(.leading)
            }
            if let aside = content.aside { Text(verbatim: aside).foregroundStyle(Palette.secondary) }
            if let message = content.message {
                ApprovalMessageView(message: message, state: state, original: original, read: read)
            }
            if let move = content.move { ApprovalMoveView(move: move, state: state) }
            if !content.fields.isEmpty { ApprovalFieldList(fields: content.fields, names: names, read: read) }
            if let event = content.event { ApprovalEventView(event: event, state: state, calendar: calendar) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A file's name or place, and what it becomes.
struct ApprovalMoveView: View {
    let move: ApprovalMove
    let state: FlowState

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FlowRow(above: nil, below: state) {
                FlowNode(symbol: "doc")
            } content: {
                line("Now", move.from)
            }
            FlowRow(above: state, below: nil) {
                FlowNode(symbol: "doc", state: state)
            } content: {
                line("Becomes", move.to)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Now \(move.from). Becomes \(move.to). \(state.spoken)")
    }

    private func line(_ label: String, _ path: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: label).font(.subheadline).foregroundStyle(Palette.muted)
            Text(verbatim: path).foregroundStyle(Palette.ink)
        }
        .multilineTextAlignment(.leading)
    }
}

/// The reasons for turning something down. Each is optional and none needs Face ID.
struct TurnDownSheet: View {
    let choose: (RejectReason?) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Why turn it down?")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                Button("Turn down without a reason") { choose(nil) }.buttonStyle(.primaryWide)
                ForEach(RejectReason.allCases, id: \.self) { reason in
                    Button(ApprovalWords.reason(reason)) { choose(reason) }.buttonStyle(.outlineWide)
                }
            }
            .padding(20)
        }
        .background(Palette.background)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
