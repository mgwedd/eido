import SwiftUI

/// Many changes one party made one after another: how they stand, what stays whatever is pressed, one
/// way to undo them all, one to stop more of them, and each of them.
struct ActivityRunView: View {
    let session: Session
    let id: String
    let size: ThingSize
    /// Opens one of its changes.
    let open: (ActivityDeed) -> Void
    /// Hears what it is called.
    let named: (String?) -> Void
    @State private var loader: Loader<ActivityRunRead>
    @State private var changes: ActivityChanges
    @State private var stop: ActivityStop?
    @State private var todos: [String: ActivityTodo] = [:]

    /// Lines the card in the chat shows before "more".
    private static let cardRows = 5

    init(
        session: Session, id: String, size: ThingSize, open: @escaping (ActivityDeed) -> Void,
        named: @escaping (String?) -> Void = { _ in }
    ) {
        self.session = session
        self.id = id
        self.size = size
        self.open = open
        self.named = named
        let gate = session.gate
        _loader = State(initialValue: session.loader { try await gate.activityRun(id) })
        _changes = State(initialValue: ActivityChanges(session))
    }

    private var run: ActivityRun? { loader.value?.run }
    private var title: String? { run.map(ActivityRunWords.title) }
    /// Who can be stopped here: a party that changed to-dos without asking.
    private var stoppable: String? {
        guard let read = loader.value, let run = read.run, run.changedTodosUnasked(read.entries) else { return nil }
        return run.party
    }
    private var unnamed: [String] {
        (loader.value?.entries ?? []).filter { $0.title == nil }.compactMap(\.thingsTodoId)
    }

    var body: some View {
        Loaded(loader: loader) { read in
            VStack(alignment: .leading, spacing: 20) {
                if let run = read.run {
                    ActivityRunPicture(run: run, isGoing: isGoing(run))
                    actions(run)
                }
                rows(read)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .reads(loader, in: session)
        .task(id: loader.readAt) { await follow() }
        .task(id: stoppable) { await makeStop() }
        .task(id: unnamed) { await readNames() }
        .announces(changes)
        .thingTitle(title)
        .onChange(of: title, initial: true) { _, title in named(title) }
    }

    // MARK: Reading

    private func isGoing(_ run: ActivityRun) -> Bool { stop?.state != .stopped && run.mayGoOn(now: Date()) }

    /// While more may still come, the card keeps up with it.
    private func follow() async {
        guard let run, isGoing(run) else { return }
        try? await Task.sleep(for: .seconds(10))
        if !Task.isCancelled { await loader.refresh() }
    }

    private func makeStop() async {
        guard let party = stoppable, stop == nil else { return }
        let made = ActivityStop(
            party: party, gate: session.gate, changed: { session.changed() }, refused: session.refused)
        stop = made
        await made.look()
    }

    /// Names only help to recognise a row, so without them the row stands.
    private func readNames() async {
        let wanted = unnamed
        guard !wanted.isEmpty, let found = try? await session.core.activityTodos(wanted) else { return }
        for todo in found { todos[todo.id] = todo }
    }

    private func name(_ id: String) -> String? {
        guard let entry = loader.value?.entries.first(where: { $0.target == id }) else { return nil }
        return ActivityWords.name(entry.title) ?? ActivityWords.name(entry.thingsTodoId.flatMap { todos[$0]?.title })
    }

    // MARK: Undo and Stop

    private var offersStop: Bool { stop.map { $0.state != .stopped } ?? false }
    private var isUndoing: Bool { run.map { changes.running.contains(ActivityChanges.key($0)) } ?? false }

    @ViewBuilder
    private func actions(_ run: ActivityRun) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if isUndoing {
                undoing(run)
            } else if !run.undoIds.isEmpty || offersStop {
                RowOrStack {
                    if !run.undoIds.isEmpty { undoAll(run) }
                    if let stop, offersStop { stopButton(stop) }
                }
            }
            if let note = changes.notes[ActivityChanges.key(run)] { ActivityNoteView(note: note) }
            if let stop { stopped(stop) }
        }
    }

    private func undoAll(_ run: ActivityRun) -> some View {
        let count = run.undoIds.count
        return Button(count == run.changes ? "Undo all \(count)" : "Undo \(count)", systemImage: "arrow.uturn.backward") {
            Task { await changes.undoAll(run, name: name) }
        }
        .buttonStyle(.outline)
        .accessibilityLabel("Undo \(ActivityRunWords.changes(count)) by \(ActivityRunWords.party(run.party))")
    }

    private func undoing(_ run: ActivityRun) -> some View {
        let done = changes.undone[ActivityChanges.key(run)] ?? 0
        return HStack(spacing: 10) {
            ProgressView()
            Text(done == 0 ? "Undoing \(run.undoIds.count)" : "\(done) of \(run.undoIds.count) undone")
                .foregroundStyle(Palette.ink)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(done == 0 ? "Undoing \(run.undoIds.count)" : "\(done) of \(run.undoIds.count) undone")
    }

    private func stopButton(_ stop: ActivityStop) -> some View {
        let party = ActivityRunWords.party(stop.party)
        return HStack(spacing: 0) {
            if stop.state == .stopping {
                ProgressView().frame(minWidth: 44, minHeight: 44).accessibilityLabel("Stopping \(party)")
            } else {
                Button("Stop \(party)", systemImage: "hand.raised") { Task { await stop.stop() } }
                    .buttonStyle(.outline)
                    .accessibilityLabel("Stop \(party) changing to-dos")
            }
            Tip(about: "About Stop",
                text: "\(party) makes no more changes to your to-dos. It still reads what it reads now.")
        }
    }

    @ViewBuilder
    private func stopped(_ stop: ActivityStop) -> some View {
        if stop.state == .stopped {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Image(systemName: "hand.raised").foregroundStyle(Palette.secondary).accessibilityHidden(true)
                Text("\(ActivityRunWords.party(stop.party)) can't change to-dos now.").foregroundStyle(Palette.ink)
            }
            .accessibilityElement(children: .combine)
            ActivityRuleLink(session: session, rule: AccessRules.todosRule(party: stop.party))
        } else if let problem = stop.problem {
            ProblemNote(text: problem)
        }
    }

    // MARK: Each change

    @ViewBuilder
    private func rows(_ read: ActivityRunRead) -> some View {
        let deeds = ActivityDays.deeds(read.entries)
        let shown = size == .card ? Array(deeds.prefix(Self.cardRows)) : deeds
        if deeds.isEmpty {
            Text("Nothing was changed here.").foregroundStyle(Palette.muted)
        } else {
            ThingRows {
                ForEach(shown) { deed in
                    ActivityDeedRow(
                        deed: deed, todo: deed.entry.thingsTodoId.flatMap { todos[$0] }, changes: changes,
                        offersUndo: !isUndoing, timed: read.run.map(ActivityRunWords.timesRows) ?? true,
                        open: { open(deed) })
                }
            }
            if shown.count < deeds.count {
                Button("\(deeds.count - shown.count) more") { session.chat.show(ThingRef(.done, ["run": id])) }
                    .buttonStyle(.quiet)
                    .accessibilityLabel("Show \(deeds.count - shown.count) more changes")
            }
        }
    }
}

/// How the changes of a run stand, as one bar and what each part of it means.
private struct ActivityRunPicture: View {
    let run: ActivityRun
    let isGoing: Bool

    private var when: String {
        let day = ISODate.parse(run.to).map { ActivityTime.day($0, now: Date()) }
        return [day, ActivityRunWords.span(run)].compactMap { $0 }.joined(separator: ", ")
    }

    var body: some View {
        let parts = ActivityRunPart.of(run)
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(ActivityRunWords.kinds(run)).foregroundStyle(Palette.ink)
                Text(isGoing ? "\(when). More may come." : when).font(.subheadline).foregroundStyle(Palette.muted)
            }
            .accessibilityElement(children: .combine)
            ActivityRunBar(parts: parts)
            VStack(alignment: .leading, spacing: 6) {
                ForEach(parts) { part in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        ActivityRunMark(kind: part.kind)
                        Text(part.words(run)).font(.subheadline).foregroundStyle(Palette.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

/// The changes of a run that stand alike.
struct ActivityRunPart: Identifiable, Equatable {
    enum Kind: Equatable { case undoable, undone, stays }

    let kind: Kind
    let count: Int

    var id: Kind { kind }

    static func of(_ run: ActivityRun) -> [ActivityRunPart] {
        [
            ActivityRunPart(kind: .undoable, count: run.undoIds.count), ActivityRunPart(kind: .undone, count: run.undone),
            ActivityRunPart(kind: .stays, count: run.kept),
        ].filter { $0.count > 0 }
    }

    func words(_ run: ActivityRun) -> String {
        let isAll = count == run.changes
        switch kind {
        case .undoable: return isAll ? "All can be undone" : "\(count) can be undone"
        case .undone: return isAll ? "All undone" : "\(count) undone"
        case .stays:
            let names = ActivityRunWords.kept(run)
            let lead = isAll ? "None can be undone" : "\(count) can't be undone"
            return names.isEmpty ? lead : "\(lead): \(names)"
        }
    }

    /// How wide each part is drawn: by its share, and never less than `least`, so that one of 200 still shows.
    static func widths(_ counts: [Int], in width: CGFloat, gap: CGFloat, least: CGFloat) -> [CGFloat] {
        let whole = counts.reduce(0, +)
        guard whole > 0 else { return [] }
        let room = max(width - gap * CGFloat(counts.count - 1) - least * CGFloat(counts.count), 0)
        return counts.map { least + room * CGFloat($0) / CGFloat(whole) }
    }
}

/// Filled while it stands and can be undone, hollow once undone, and solid ink when it stays.
private struct ActivityRunShape: View {
    let kind: ActivityRunPart.Kind

    var body: some View {
        switch kind {
        case .undoable: Capsule().fill(Palette.line)
        case .undone: Capsule().strokeBorder(Palette.line, lineWidth: 2)
        case .stays: Capsule().fill(Palette.ink)
        }
    }
}

private struct ActivityRunMark: View {
    let kind: ActivityRunPart.Kind
    @ScaledMetric(relativeTo: .subheadline) private var size: CGFloat = 11

    var body: some View {
        ActivityRunShape(kind: kind).frame(width: size, height: size).accessibilityHidden(true)
    }
}

private struct ActivityRunBar: View {
    let parts: [ActivityRunPart]
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 14

    var body: some View {
        GeometryReader { proxy in
            let widths = ActivityRunPart.widths(
                parts.map(\.count), in: proxy.size.width, gap: 3, least: height)
            HStack(spacing: 3) {
                ForEach(parts.indices, id: \.self) { index in
                    ActivityRunShape(kind: parts[index].kind).frame(width: widths[index])
                }
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}
