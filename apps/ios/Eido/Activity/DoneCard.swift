import SwiftUI

/// "What eido did": what needs the owner first, then day by day what they decided and what eido
/// did on its own. With an `intent`, that one change and nothing else, and with a `run`, everything
/// that was changed in it.
struct DoneCard: View {
    let session: Session
    let intent: String?
    let run: String?
    let size: ThingSize

    var body: some View {
        if let intent, !intent.isEmpty {
            one(intent).id(intent)
        } else if let run, !run.isEmpty {
            many(run).id(run)
        } else {
            ActivityListView(session: session, size: size)
        }
    }

    @ViewBuilder
    private func one(_ intent: String) -> some View {
        switch size {
        case .card: ActivityThingView(session: session, id: intent)
        case .full: ScrollView { ActivityThingView(session: session, id: intent).padding(20) }
        }
    }

    @ViewBuilder
    private func many(_ run: String) -> some View {
        switch size {
        case .card:
            ActivityRunView(session: session, id: run, size: .card) { deed in
                session.chat.show(ThingRef(.done, ["intent": deed.entry.target]))
            }
        case .full: ActivityFullRunView(session: session, id: run)
        }
    }
}

/// A change or a run opened from the list, over it, with the way back.
private struct ActivityOpening: Hashable, Identifiable {
    let intent: String
    /// The row it was opened from, so the record is read from there.
    let seq: Int?
    /// It stands for its whole run.
    var isRun = false

    var id: Self { self }
}

/// A run at full size, with each of its changes opening over it.
private struct ActivityFullRunView: View {
    let session: Session
    let id: String
    var named: (String?) -> Void = { _ in }
    @State private var opened: ActivityOpening?

    var body: some View {
        ScrollView {
            ActivityRunView(
                session: session, id: id, size: .full,
                open: { opened = ActivityOpening(intent: $0.entry.target, seq: $0.entry.seq) }, named: named
            )
            .padding(20)
        }
        .navigationDestination(item: $opened) { opening in
            ActivityPushedView(session: session, opening: opening)
        }
    }
}

private struct ActivityListView: View {
    let session: Session
    let size: ThingSize
    @State private var log: ActivityLog
    @State private var loader: Loader<Date>
    @State private var changes: ActivityChanges
    @State private var chain: Loader<ActivityChain>
    /// The folded groups that are open.
    @State private var unfolded: Set<String> = []
    @State private var opened: ActivityOpening?

    init(session: Session, size: ThingSize) {
        self.session = session
        self.size = size
        let gate = session.gate
        let log = ActivityLog(gate: gate, core: session.core)
        _log = State(initialValue: log)
        _loader = State(initialValue: session.loader {
            try await log.refresh()
            return Date()
        })
        _changes = State(initialValue: ActivityChanges(session))
        _chain = State(initialValue: session.loader { try await gate.activityChain() })
    }

    var body: some View {
        sized
            .reads(loader, in: session)
            .task(id: log.unnamed) { await log.readNames() }
            .task(id: log.hasLoaded) { if size == .card { await log.fill() } }
            .announces(changes)
    }

    @ViewBuilder
    private var sized: some View {
        switch size {
        case .card:
            content
        case .full:
            ScrollView { content.padding(20) }
                .pullsToRead { await loader.refresh() }
                .navigationDestination(item: $opened) { opening in
                    ActivityPushedView(session: session, opening: opening)
                }
                .task { if chain.value == nil { await chain.refresh() } }
                // Once the Mac answers again, a check that did not reach it is made again.
                .onChange(of: loader.readAt) {
                    if chain.problem != nil { Task { await chain.refresh() } }
                }
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 20) {
            if size == .full { ActivityBrokenRecord(chain: chain) }
            Loaded(loader: loader, rows: 4) { _ in
                VStack(alignment: .leading, spacing: 20) {
                    needs
                    days
                    earlier
                }
            }
            if size == .full { foot }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: What needs the owner

    private var issues: [ActivityNotRun] { log.issues.filter { !changes.settled.contains($0.id) } }
    /// The card in the chat stays short; the rest is one tap away.
    private var shownIssues: [ActivityNotRun] { size == .card ? Array(issues.prefix(5)) : issues }

    @ViewBuilder
    private var needs: some View {
        if !issues.isEmpty || session.waiting.count > 0 {
            ThingRows {
                ForEach(shownIssues) { issue($0) }
                if shownIssues.count < issues.count { moreIssues }
                if session.waiting.count > 0 { waiting }
            }
        }
        if log.issuesFailed {
            ProblemNote(
                text: "Can't check whether your changes went through.",
                action: ("Check again", { Task { await loader.refresh() } }))
        }
    }

    private func issue(_ item: ActivityNotRun) -> some View {
        let name = log.name(item)
        let kind = ActivityWords.kind(item.kind)
        let issue = ActivityIssue(item)
        return ThingRow(
            title: name ?? kind, detail: name == nil || item.isAltered ? issue.label : "\(issue.label): \(kind)",
            detailColor: issue.state.color, opens: true, spokenState: issue.state.spoken,
            action: { open(item.id, seq: nil) }
        ) {
            StateDot(state: issue.state)
        }
    }

    private var moreIssues: some View {
        ThingRow(
            title: "\(issues.count - shownIssues.count) more", opens: true,
            spokenState: FlowState.stopped.spoken, action: { session.chat.show(ThingRef(.done)) }
        ) {
            StateDot(state: .stopped)
        }
    }

    private var waiting: some View {
        let count = session.waiting.count
        return ThingRow(
            title: count == 1 ? "1 waits for you" : "\(count) wait for you", opens: true,
            action: { session.chat.open(ThingRef(.waiting)) }
        ) {
            StateDot(state: .waiting)
        }
    }

    // MARK: Day by day

    private var shownDays: [ActivityDay] { size == .full ? log.days : log.days.filter(\.hasChanges) }

    @ViewBuilder
    private var days: some View {
        ForEach(shownDays) { day in
            ActivityDayView(
                day: day, isFull: size == .full, todos: log.todos, changes: changes, unfolded: $unfolded,
                open: { deed in
                    if let run = deed.run { openRun(run.id) } else { open(deed.entry.target, seq: deed.entry.seq) }
                })
        }
        if shownDays.isEmpty, log.more == .idle {
            Text(log.cursor == nil ? "Nothing done yet." : "Nothing done lately.").foregroundStyle(Palette.muted)
        }
    }

    @ViewBuilder
    private var earlier: some View {
        if log.isSwitching, loader.isLoading {
            LoadingNote(isSlow: loader.isSlow)
        } else if log.more == .loading {
            LoadingNote(isSlow: false)
        } else if log.more == .failed {
            // While the whole card can't be read, the note over it speaks for this too.
            if loader.problem == nil {
                ProblemNote(
                    text: "Earlier days could not be loaded.",
                    action: ("Retry", { Task { await log.showEarlier() } }))
            }
        } else if log.cursor != nil {
            Button("Show earlier") { Task { await log.showEarlier() } }.buttonStyle(.outline)
        }
    }

    // MARK: Full size only

    private var foot: some View {
        VStack(alignment: .leading, spacing: 8) {
            if log.hasLoaded {
                Button(log.showsReads ? "Hide what it read" : "Show what it read") {
                    log.toggleReads()
                    Task { await loader.refresh() }
                }
                .buttonStyle(.outline)
            }
            if loader.problem != .offline || chain.problem != .offline { ActivityRecordCheck(chain: chain) }
        }
    }

    private func open(_ intent: String, seq: Int?) {
        switch size {
        case .card: session.chat.show(ThingRef(.done, ["intent": intent]))
        case .full: opened = ActivityOpening(intent: intent, seq: seq)
        }
    }

    private func openRun(_ id: String) {
        switch size {
        case .card: session.chat.show(ThingRef(.done, ["run": id]))
        case .full: opened = ActivityOpening(intent: id, seq: nil, isRun: true)
        }
    }
}

/// One change, or one run, over the full-size list. It names itself, as the list's own title stays behind.
private struct ActivityPushedView: View {
    let session: Session
    let opening: ActivityOpening
    @State private var name: String?

    var body: some View {
        Group {
            if opening.isRun {
                ActivityFullRunView(session: session, id: opening.intent, named: { name = $0 })
            } else {
                ScrollView {
                    ActivityThingView(
                        session: session, id: opening.intent, seq: opening.seq, named: { name = $0 }
                    )
                    .padding(20)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Palette.background)
        .navigationTitle(name ?? "What eido did")
        .navigationBarTitleDisplayMode(.inline)
        .solidBar()
    }
}

/// The result of checking the whole record, when it is broken: that comes before everything else.
private struct ActivityBrokenRecord: View {
    let chain: Loader<ActivityChain>

    var body: some View {
        if let found = chain.value, !found.ok {
            ProblemNote(
                text: ActivityRecordWords.broken(found), isWarning: true,
                action: ("Check again", { Task { await chain.refresh() } }))
        }
    }
}

/// The same check when nothing is wrong, or when it could not be made.
private struct ActivityRecordCheck: View {
    let chain: Loader<ActivityChain>

    var body: some View {
        if chain.isLoading {
            HStack(spacing: 10) {
                ProgressView()
                Text(chain.isSlow ? "Still checking the record" : "Checking the record")
                    .font(.subheadline).foregroundStyle(Palette.muted)
            }
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
        } else if chain.problem != nil {
            ProblemNote(
                text: "The record could not be checked.",
                action: ("Check again", { Task { await chain.refresh() } }))
        } else if let found = chain.value, found.ok {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                StateDot(state: .done)
                Text(ActivityRecordWords.sound(found)).font(.subheadline).foregroundStyle(Palette.muted)
            }
            .accessibilityElement(children: .combine)
            Button("Check again") { Task { await chain.refresh() } }.buttonStyle(.quiet)
        }
    }
}

/// What the check of the record says.
enum ActivityRecordWords {
    static func sound(_ chain: ActivityChain) -> String {
        guard let rows = chain.rows else { return "Checked, complete and unaltered" }
        return "Checked, complete and unaltered: \(rows.formatted()) \(rows == 1 ? "entry" : "entries")"
    }

    static func broken(_ chain: ActivityChain) -> String {
        guard let seq = chain.brokenAtSeq, seq >= 1 else { return "The record did not pass its check." }
        return "The record is broken at entry \(seq.formatted()). Entries after this point can't be trusted."
    }
}
