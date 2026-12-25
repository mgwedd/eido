import SwiftUI

/// Who waits for the owner's answer, and who the owner waits for.
struct RepliesCard: View {
    let session: Session
    @State private var model: RepliesModel
    @State private var opened: Set<Int> = []
    @State private var showsAll = false

    /// Rows shown before "Show more".
    private static let folded = 5

    init(session: Session) {
        self.session = session
        _model = State(initialValue: RepliesModel(
            core: session.core, gate: session.gate, changed: { [weak session] in session?.changed() },
            refused: session.refused))
    }

    private var today: DueDay? { DueDay(Date(), in: .current) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let missing = model.missingMail {
                ProblemNote(text: missing, action: ("See connections", { session.chat.show(ThingRef(.connections)) }))
            }
            Loaded(loader: model.owed, others: [model.awaited], rows: 3) { _ in
                owedRows
                awaitedRows
            }
        }
        .settles(on: opened)
        .settles(on: model.awaited.value == nil)
        .frame(maxWidth: .infinity, alignment: .leading)
        .thingTitle(model.owed.value != nil && model.owedCount == 0 ? "You owe no replies" : nil)
        .reads(model.owed, in: session)
        .reads(model.awaited, in: session)
        .reads(model.connections, in: session)
    }

    private var isMailRead: Bool {
        model.connections.value != nil && model.connections.problem == nil && model.missingMail == nil
    }

    @ViewBuilder
    private var owedRows: some View {
        let rows = model.owedRows
        if rows.isEmpty {
            // With a mail connection stopped, or not known to work, somebody may be.
            EmptyNote(text: "Nobody is waiting to hear from you.", isDone: isMailRead)
        } else if let today {
            ThingRows {
                ForEach(showsAll ? rows : Array(rows.prefix(Self.folded))) { reply in
                    OwedRow(
                        reply: reply, today: today, model: model, session: session, isOpen: opened.contains(reply.id),
                        toggle: { toggle(reply) })
                }
            }
            if rows.count > Self.folded {
                Button(showsAll ? "Show less" : "Show \(rows.count - Self.folded) more") { showsAll.toggle() }
                    .buttonStyle(.quiet)
            }
        }
    }

    @ViewBuilder
    private var awaitedRows: some View {
        let rows = model.awaitedRows
        if !rows.isEmpty, let today {
            VStack(alignment: .leading, spacing: 4) {
                Text("You wait for them")
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .padding(.top, 4)
                    .accessibilityAddTraits(.isHeader)
                ThingRows {
                    ForEach(rows) { item in AwaitedRow(item: item, today: today, model: model, session: session) }
                }
            }
        }
    }

    private func toggle(_ reply: OwedReply) {
        guard opened.remove(reply.id) == nil else { return }
        opened.insert(reply.id)
        Task { await model.prepare(reply) }
    }
}

/// One reply the owner owes: who, about what, for how long, and what can be done about it.
private struct OwedRow: View {
    let reply: OwedReply
    let today: DueDay
    let model: RepliesModel
    let session: Session
    let isOpen: Bool
    let toggle: () -> Void

    private var work: RepliesModel.Work? { model.work(reply.id) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ThingRow(
                title: reply.who, detail: detail, opens: !isOpen, spokenState: isOpen ? "Open" : nil,
                badge: reply.isText
                    ? RowBadge(symbol: "message", spoken: "by text") : RowBadge(symbol: "envelope", spoken: "by email"),
                action: toggle
            ) {
                StateDot(state: model.isSettled(reply.id) ? .done : .waiting)
            }
            VStack(alignment: .leading, spacing: 10) {
                if isOpen && !model.isSettled(reply.id) { opened }
                RowActions(work: work, name: reply.who, undo: { await model.undo(reply.id) }) {
                    standing
                    settle
                }
            }
            .padding(.leading, 25)
            .padding(.bottom, 12)
        }
    }

    private var detail: String {
        [
            reply.row.subject, ReplyWords.waiting(since: reply.row.date, now: Date()),
            ReplyWords.deadline(reply.deadline, today: today),
        ]
        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
    }

    @ViewBuilder
    private var standing: some View {
        switch model.standing(reply) {
        case .open:
            if reply.drafts > 0 {
                if !isOpen {
                    Button("Reply", action: toggle).buttonStyle(.outline).accessibilityLabel("Reply to \(reply.who)")
                }
            } else {
                draftButton
            }
        case .waits(let intent):
            Button("Review") { session.chat.show(ThingRef(.waiting, ["intent": intent])) }
                .buttonStyle(.primary)
                .accessibilityLabel("Review the reply to \(reply.who)")
        case .draftSaved(let intent): record("Draft saved", intent)
        case .sent(let intent): record("Sent", intent)
        case .inHand(let intent): record("Approved", intent)
        }
    }

    /// Asks the model on the Mac for a draft. A text conversation takes only a text the owner picked.
    @ViewBuilder
    private var draftButton: some View {
        if !reply.isText {
            Button("Draft") { draft(nil) }
                .buttonStyle(.outline)
                .accessibilityLabel("Draft a reply to \(reply.who)")
                .accessibilityHint("eido writes it and sends nothing")
        }
    }

    private func record(_ title: String, _ intent: String) -> some View {
        Button(title) { session.chat.show(ThingRef(.done, ["intent": intent])) }
            .buttonStyle(.outline)
            .accessibilityHint("Opens what eido did")
    }

    private var settle: some View {
        Button("Done") { Task { await model.settle(reply) } }
            .buttonStyle(.quiet)
            .accessibilityLabel("Take \(reply.who) off the list")
            .accessibilityHint("Sends nothing")
    }

    @ViewBuilder
    private var opened: some View {
        if model.standing(reply) == .open {
            if let loader = model.prepared[reply.id] {
                Loaded(loader: loader) { prepared in
                    if let prepared {
                        PreparedReplyView(prepared: prepared, isBusy: work == .drafting, use: { draft($0) })
                    } else {
                        Text("eido has no reply ready.").font(.subheadline).foregroundStyle(Palette.muted)
                        draftButton
                    }
                }
            } else if reply.drafts > 0 {
                LoadingNote(isSlow: false)
            } else if reply.preparation == "preparing" {
                Text("eido is still preparing a reply.").font(.subheadline).foregroundStyle(Palette.muted)
            } else {
                Text("eido has no reply ready.").font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
        Button {
            session.chat.show(ThingRef(.document, ["id": reply.row.documentId]))
        } label: {
            Label(reply.isText ? "Read the message" : "Read the mail", systemImage: "doc.text")
        }
        .buttonStyle(.quiet)
    }

    private func draft(_ text: String?) {
        Task {
            guard let intent = await model.draft(reply, text: text) else { return }
            session.chat.show(ThingRef(.waiting, ["intent": intent]))
        }
    }
}

/// What eido prepared: what the thread is about, and texts to pick from and change.
private struct PreparedReplyView: View {
    let prepared: PreparedReply
    let isBusy: Bool
    let use: (String?) -> Void
    @State private var choice: Int?
    @State private var text = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if prepared.injectionSuspected {
                Text("This message tries to tell eido what to do. Read the reply closely.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.stopped)
            }
            if prepared.outOfDate {
                Text("Written before the newest message.").font(.subheadline).foregroundStyle(Palette.waiting)
            }
            ForEach(Array(facts.enumerated()), id: \.offset) { _, fact in
                Text(verbatim: ApprovalText.line(fact)).font(.subheadline).foregroundStyle(Palette.secondary)
            }
            ForEach(Array(prepared.options.enumerated()), id: \.offset) { index, option in
                Button { pick(index, option) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: choice == index ? "largecircle.fill.circle" : "circle")
                            .foregroundStyle(Palette.muted)
                        Text(verbatim: ApprovalText.line(option.outcome)).foregroundStyle(Palette.ink).multilineTextAlignment(.leading)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.press)
                .accessibilityLabel(ApprovalText.line(option.outcome))
                .accessibilityAddTraits(choice == index ? [.isButton, .isSelected] : .isButton)
            }
            if choice != nil { editor }
        }
    }

    private var facts: [String] {
        prepared.summary + [prepared.ask.map { "Asks: \($0.text)" }, prepared.deadline.map { "By: \($0.text)" }]
            .compactMap { $0 }
    }

    @ViewBuilder
    private var editor: some View {
        TextField("Your reply", text: $text, axis: .vertical)
            .lineLimit(3...)
            .padding(12)
            .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
            .accessibilityLabel("Your reply")
        UnseenNote(text: text)
        if text.contains("[[") || text.contains("]]") {
            Text(verbatim: "Fill in or remove what is in [[brackets]].").font(.subheadline).foregroundStyle(Palette.waiting)
        }
        if let copyOnly = prepared.copyOnly {
            Text(copyOnly == "group" ? "eido can't write to a group. Copy it instead." : "eido can't write to this chat. Copy it instead.")
                .font(.subheadline)
                .foregroundStyle(Palette.muted)
            PrivateCopyButton(title: "Copy", text: text).disabled(!RepliesModel.isFinished(text))
        } else {
            Button("Review and send") { use(text) }
                .buttonStyle(.primary)
                .disabled(isBusy || !RepliesModel.isFinished(text))
                .accessibilityHint("Nothing is sent until you approve it")
        }
    }

    private func pick(_ index: Int, _ option: PreparedReply.Option) {
        choice = index
        // A model wrote it, and a box can't show what is invisible, so none of that gets in.
        text = ApprovalText.withoutUnseen(option.body)
    }
}

/// One reply the owner waits for.
private struct AwaitedRow: View {
    let item: DueItem
    let today: DueDay
    let model: RepliesModel
    let session: Session

    private var who: String { item.party ?? "Unknown" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ThingRow(
                title: who,
                detail: [
                    ReplyWords.subject(item), ReplyWords.awaited(since: item.source.occurredAt, now: Date()),
                    ReplyWords.expected(item.day, today: today),
                ].compactMap { $0 }.joined(separator: ", "),
                opens: true,
                action: { session.chat.show(ThingRef(.document, ["id": item.source.documentId])) }
            ) {
                StateDot(state: .done)
            }
            RowActions(work: model.work(item.id), name: who, undo: { await model.undo(item.id) }) {
                Button("Done") { Task { await model.settle(item) } }
                    .buttonStyle(.quiet)
                    .accessibilityLabel("Stop waiting for \(who)")
                    .accessibilityHint("Sends nothing")
            }
            .padding(.leading, 25)
            .padding(.bottom, 12)
        }
    }
}

/// What can be done about a row, or what is being done, and why it did not work.
private struct RowActions<Actions: View>: View {
    let work: RepliesModel.Work?
    let name: String
    let undo: @MainActor () async -> Void
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch work {
            case .drafting?: busy("eido is working on it")
            case .settling?, .undoing?: busy("Saving")
            case .settled(let canUndo, _)?: settled(canUndo)
            case .draftFailed?, .settleFailed?, nil: buttons
            }
            if let problem { ProblemNote(text: problem) }
        }
    }

    private var buttons: some View {
        RowOrStack(spacing: 8, stackSpacing: 8) { actions }
    }

    private func busy(_ words: String) -> some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(words).font(.subheadline).foregroundStyle(Palette.muted)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(words)
    }

    private func settled(_ canUndo: Bool) -> some View {
        HStack(spacing: 8) {
            Text("Off the list.").font(.subheadline).foregroundStyle(Palette.muted)
            if canUndo {
                Button("Undo") { Task { await undo() } }
                    .buttonStyle(.quiet)
                    .accessibilityLabel("Put \(name) back on the list")
            }
        }
        .frame(minHeight: 44)
    }

    private var problem: String? {
        switch work {
        case .draftFailed(let problem)?: problem.message
        case .settleFailed(let problem)?: problem.message
        case .settled(_, let problem?)?: problem.message
        default: nil
        }
    }
}
