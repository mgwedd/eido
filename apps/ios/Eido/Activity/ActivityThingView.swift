import SwiftUI

/// One change: where it stands, the one thing left to do about it, and the steps it took.
struct ActivityThingView: View {
    let session: Session
    let id: String
    let named: (String?) -> Void
    @State private var loader: Loader<ActivityStory>
    @State private var changes: ActivityChanges

    /// `seq` is a row of the record known to be about this change. `named` hears what it is called.
    init(session: Session, id: String, seq: Int? = nil, named: @escaping (String?) -> Void = { _ in }) {
        self.session = session
        self.id = id
        self.named = named
        let reader = ActivityStoryReader(gate: session.gate, core: session.core)
        _loader = State(initialValue: session.loader { try await reader.read(id, near: seq) })
        _changes = State(initialValue: ActivityChanges(session))
    }

    var body: some View {
        Loaded(loader: loader) { story in
            VStack(alignment: .leading, spacing: 20) {
                standing(story)
                if let note = changes.notes[id] { ActivityNoteView(note: note) }
                if changes.running.contains(id) { ActivityWorking() }
                if !story.steps.isEmpty { ActivityHistoryView(steps: story.steps) }
                ActivityStoryCodes(story: story)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .reads(loader, in: session)
        .announces(changes)
        .thingTitle(loader.value?.name)
        .onChange(of: loader.value?.name, initial: true) { _, name in named(name) }
    }

    /// Nothing is offered while a request is on its way, or once it is settled here.
    private var isIdle: Bool { !changes.running.contains(id) && !changes.settled.contains(id) }

    @ViewBuilder
    private func standing(_ story: ActivityStory) -> some View {
        switch story.ending {
        case .altered:
            AlteredView(
                copy: story.copy, kind: story.item?.kind ?? "", isIdle: isIdle, again: again,
                discard: { kind in Task { await changes.discard(id, kind: kind) } })
        case .notRun(let item):
            ActivityNotRunView(
                session: session, item: item, settled: ActivityWords.settled(story.todo), what: story.what,
                isIdle: isIdle, changes: changes,
                connect: { session.chat.show(ThingRef(.connections, ["connector": $0])) })
        case .done, .undone:
            finished(story)
        case .turnedDown, .failed, .approved:
            if let last = story.steps.last, let words = story.lastStep {
                ActivityLine(
                    text: words, detail: story.what,
                    state: ActivityHistoryWords.state(last, isLast: true))
            }
            if let page = story.rulePage { ActivityRuleLink(session: session, page: page) }
        case .waiting:
            ActivityLine(text: FlowState.waiting.spoken, detail: story.what, state: .waiting)
            Button("Open it") { session.chat.show(ThingRef(.waiting, ["intent": id])) }.buttonStyle(.primary)
        case .unknown:
            Text("Nothing is recorded for this.").foregroundStyle(Palette.muted)
        }
    }

    @ViewBuilder
    private func finished(_ story: ActivityStory) -> some View {
        ActivityLine(text: story.ending == .undone ? "Undone" : "Done", detail: story.what, state: .done)
        if story.canUndo, isIdle {
            Button("Undo", systemImage: "arrow.uturn.backward") { Task { await changes.undo(id) } }
                .buttonStyle(.outline)
        }
        if story.isGmailDraft, isIdle {
            Button("Discard draft", action: discardDraft)
                .buttonStyle(.outline)
                .accessibilityHint("Asks for your approval first")
        }
    }

    private func again(_ copy: AlteredCopy) {
        Task {
            if let made = await changes.again(copy) { session.chat.show(ThingRef(.waiting, ["intent": made])) }
        }
    }

    private func discardDraft() {
        Task {
            if let made = await changes.discardDraft(id) { session.chat.show(ThingRef(.waiting, ["intent": made])) }
        }
    }
}

/// A change that did not complete: why, in plain words, and what can still be done.
private struct ActivityNotRunView: View {
    let session: Session
    let item: ActivityNotRun
    /// What became of the to-do in Things since, which can be the answer to whether it happened.
    let settled: String?
    let what: String?
    let isIdle: Bool
    let changes: ActivityChanges
    let connect: (String) -> Void

    private var issue: ActivityIssue { ActivityIssue(item) }

    var body: some View {
        ActivityLine(text: issue.label, detail: what, state: issue.state)
        Text(issue.text).foregroundStyle(Palette.ink)
        if let settled { Text(settled).foregroundStyle(Palette.ink) }
        if let page = ActivityIssue.rulePage(item) { ActivityRuleLink(session: session, page: page) }
        if let connection = issue.connection {
            Button("Open Connections") { connect(connection) }.buttonStyle(.outline)
        }
        if isIdle { remedy }
    }

    @ViewBuilder
    private var remedy: some View {
        switch issue.remedy {
        case .tryAgain:
            Button("Try again") { Task { await changes.tryAgain(item.id) } }.buttonStyle(.primary)
        case .sayWhether:
            ActivityChoices {
                Button("It happened") { say(true) }.buttonStyle(.outlineWide)
                Button("It didn't happen") { say(false) }.buttonStyle(.outlineWide)
            }
        case .settleAltered, .nothing:
            EmptyView()
        }
    }

    private func say(_ happened: Bool) {
        Task { await changes.say(item.id, happened: happened) }
    }
}

/// The way to the rule that decided, which is changed in eido on the web.
struct ActivityRuleLink: View {
    let session: Session
    let page: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        if session.isDemo {
            Text("The rule is under Who gets what, in eido on your Mac.").font(.subheadline).foregroundStyle(Palette.muted)
        } else if let address = session.origin.url(page) {
            Button("See the rule", systemImage: "arrow.up.right") { openURL(address) }
                .buttonStyle(.outline)
                .accessibilityHint("Opens eido in your browser")
        }
    }
}

/// The state of a change on one line, and what it was under it.
struct ActivityLine: View {
    let text: String
    let detail: String?
    let state: FlowState

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: state)
            VStack(alignment: .leading, spacing: 2) {
                Text(text).font(.title3.weight(.semibold))
                    .foregroundStyle(state == .done ? Palette.ink : state.color)
                if let detail { Text(detail).foregroundStyle(Palette.muted) }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

struct ActivityWorking: View {
    var body: some View {
        ProgressView().frame(minHeight: 44).accessibilityLabel("Working")
    }
}

/// Two buttons side by side, or one above the other when the text is large.
struct ActivityChoices<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        RowOrStack { content }
    }
}

/// The steps of a change, oldest first, on one line.
private struct ActivityHistoryView: View {
    let steps: [ActivityStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("History")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Palette.muted)
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 0) {
                ForEach(steps.indices, id: \.self) { index in row(index) }
            }
        }
    }

    private func state(_ index: Int) -> FlowState {
        ActivityHistoryWords.state(steps[index], isLast: index == steps.count - 1)
    }

    private func row(_ index: Int) -> some View {
        let isLast = index == steps.count - 1
        return FlowRow(above: index == 0 ? nil : state(index), below: isLast ? nil : state(index + 1)) {
            StateDot(state: state(index))
        } content: {
            VStack(alignment: .leading, spacing: 2) {
                Text(ActivityHistoryWords.words(steps[index])).foregroundStyle(Palette.ink)
                Text(ActivityTime.dayTime(steps[index].at)).font(.subheadline).foregroundStyle(Palette.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The ids and codes behind a change, for whoever asks for them.
private struct ActivityStoryCodes: View {
    let story: ActivityStory
    @State private var isOpen = false

    var body: some View {
        if isOpen {
            VStack(alignment: .leading, spacing: 8) {
                ActivityFact(label: "Id", value: story.id)
                if let item = story.item { ActivityFact(label: "Code", value: item.code) }
                if let entry = story.entry {
                    ActivityFact(label: "Entry", value: String(entry.seq))
                    ActivityFact(label: "Hash", value: entry.detailHash)
                }
                if let hash = story.copy?.approvedHash { ActivityFact(label: "Hash of what you approved", value: hash) }
            }
        } else {
            Button("Show codes") { isOpen = true }.buttonStyle(.quiet)
        }
    }
}
