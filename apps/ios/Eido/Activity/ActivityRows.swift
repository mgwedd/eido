import Accessibility
import SwiftUI

/// One day: what the owner decided, then what eido did on its own on one line that opens.
struct ActivityDayView: View {
    let day: ActivityDay
    /// At full size the rest of the record is there too, folded.
    let isFull: Bool
    let todos: [String: ActivityTodo]
    let changes: ActivityChanges
    @Binding var unfolded: Set<String>
    let open: (ActivityDeed) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(day.label)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Palette.muted)
                .accessibilityAddTraits(.isHeader)
            ThingRows {
                ForEach(day.of(.stopped) + day.of(.yours)) { row($0) }
                fold(.alone, title: { $0 == 1 ? "eido did 1 thing on its own" : "eido did \($0) on its own" })
                if isFull {
                    fold(.read, title: { $0 == 1 ? "eido read 1 thing" : "eido read \($0) things" })
                    fold(.other, title: { $0 == 1 ? "1 other entry" : "\($0) other entries" })
                }
            }
        }
    }

    @ViewBuilder
    private func fold(_ group: ActivityDeed.Group, title: (Int) -> String) -> some View {
        let deeds = day.of(group)
        let count = day.count(group)
        if !deeds.isEmpty {
            let key = "\(day.id.timeIntervalSince1970) \(group)"
            let isOpen = unfolded.contains(key)
            VStack(alignment: .leading, spacing: 0) {
                ActivityFoldButton(title: title(count), count: count, isOpen: isOpen) { toggle(key) }
                if isOpen {
                    ThingRows { ForEach(deeds) { row($0) } }.padding(.leading, 12)
                }
            }
        }
    }

    private func toggle(_ key: String) {
        if unfolded.remove(key) == nil { unfolded.insert(key) }
    }

    @ViewBuilder
    private func row(_ deed: ActivityDeed) -> some View {
        if let run = deed.run {
            ActivityRunRow(run: run, open: { open(deed) })
        } else if deed.intentId != nil {
            ActivityDeedRow(
                deed: deed, todo: deed.entry.thingsTodoId.flatMap { todos[$0] }, changes: changes, open: { open(deed) })
        } else {
            ActivityEntryRow(deed: deed)
        }
    }
}

/// The line that stands for several, with a small bracket around their marks.
private struct ActivityFoldButton: View {
    let title: String
    let count: Int
    let isOpen: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 12) {
                ActivityFoldMark(count: count)
                Text(title).font(.body.weight(.medium)).foregroundStyle(Palette.ink).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: isOpen ? "chevron.up" : "chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The button stays the element of its own words, so what is said of them names it.
        .accessibilityLabel(title)
        .accessibilityValue(isOpen ? "Open" : "Folded")
    }
}

/// Up to four dots in a column, held by a bracket.
private struct ActivityFoldMark: View {
    let count: Int
    @ScaledMetric(relativeTo: .body) private var dot: CGFloat = 6

    var body: some View {
        HStack(spacing: 2) {
            VStack(spacing: 3) {
                ForEach(0..<min(count, 4), id: \.self) { _ in
                    Circle().fill(Palette.line).frame(width: dot, height: dot)
                }
            }
            ActivityBracket().stroke(Palette.line, lineWidth: 1.5).frame(width: 4)
        }
        .fixedSize()
        .frame(minWidth: 13)
        .accessibilityHidden(true)
    }
}

private struct ActivityBracket: Shape {
    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: rect.minX, y: rect.minY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
        }
    }
}

/// Many changes one after another, in one line. What it changed, Undo and Stop are behind it.
private struct ActivityRunRow: View {
    let run: ActivityRun
    let open: () -> Void

    var body: some View {
        let undone = run.undone == run.changes ? "All undone" : run.undone > 0 ? "\(run.undone) undone" : nil
        ThingRow(
            title: ActivityRunWords.title(run),
            detail: [ActivityRunWords.span(run), undone].compactMap { $0 }.joined(separator: ", "), opens: true,
            spokenState: undone == nil ? FlowState.done.spoken : nil, action: open
        ) {
            StateDot(state: .done)
        }
    }
}

/// One change. It opens its own screen, and Undo is beside it while it can be undone.
struct ActivityDeedRow: View {
    let deed: ActivityDeed
    let todo: ActivityTodo?
    let changes: ActivityChanges
    /// Off while the whole run it is in is being undone.
    var offersUndo = true
    /// Off where the time would only repeat what stands above the rows.
    var timed = true
    let open: () -> Void

    private var id: String { deed.entry.target }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ThingRow(
                title: deed.title(todo), detail: deed.detail(todo, timed: timed),
                detailColor: deed.group == .stopped ? Palette.stopped : Palette.muted,
                spokenState: spokenState, action: open
            ) {
                StateDot(state: deed.group == .stopped ? .stopped : .done)
            } trailing: {
                undo
            }
            if let note = changes.notes[id], note.isProblem || !note.left.isEmpty {
                ActivityNoteView(note: note).padding(.bottom, 8)
            }
        }
    }

    /// The mark in words, where the line does not say it.
    private var spokenState: String? {
        if deed.group == .stopped { return FlowState.stopped.spoken }
        return deed.note == nil ? FlowState.done.spoken : nil
    }

    @ViewBuilder
    private var undo: some View {
        if changes.running.contains(id) {
            ProgressView().accessibilityLabel("Undoing")
        } else if deed.undo == .available, offersUndo {
            Button("Undo", systemImage: "arrow.uturn.backward") { Task { await changes.undo(id) } }
                .buttonStyle(.quiet)
                .accessibilityLabel("Undo: \(deed.title(todo))")
        }
    }
}

/// A row of the record that is about no change, such as a sign-in. It opens to when and by whom,
/// and to its codes for whoever asks.
private struct ActivityEntryRow: View {
    let deed: ActivityDeed
    @State private var isOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ThingRow(
                title: deed.what, detail: deed.detail(nil),
                detailColor: deed.group == .stopped ? Palette.stopped : Palette.muted,
                spokenState: deed.group == .stopped ? FlowState.stopped.spoken : nil, action: { isOpen.toggle() }
            ) {
                StateDot(state: deed.group == .stopped ? .stopped : .done)
            }
            .accessibilityValue(isOpen ? "Open" : "Folded")
            if isOpen { ActivityEntryDetails(entry: deed.entry, showsTime: true).padding(.leading, 25) }
        }
    }
}

/// When it was and by whom, then the codes the record keeps, only when asked for.
struct ActivityEntryDetails: View {
    let entry: ActivityEntry
    /// Off where the time already stands on the screen.
    let showsTime: Bool
    @State private var showsCodes = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showsTime {
                ActivityFact(label: "Time", value: ActivityTime.dayTime(entry.ts))
                ActivityFact(label: "By", value: by)
            }
            if showsCodes {
                ActivityFact(label: "Entry", value: String(entry.seq))
                ActivityFact(label: "Code", value: entry.action)
                ActivityFact(label: "Id", value: entry.target)
                ActivityFact(label: "Hash", value: entry.detailHash)
            } else {
                Button("Show codes") { showsCodes = true }.buttonStyle(.quiet)
            }
        }
        .padding(.bottom, 8)
    }

    private var by: String {
        switch entry.actor {
        case .you: "You"
        case .auto: "eido, on its own"
        case .gate: "Your Mac"
        }
    }
}

struct ActivityFact: View {
    let label: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(Palette.muted)
            Text(verbatim: ApprovalText.line(value)).font(.subheadline).foregroundStyle(Palette.ink)
        }
        .accessibilityElement(children: .combine)
    }
}

/// What came of the last thing done here.
struct ActivityNoteView: View {
    let note: ActivityNote

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if note.isProblem {
                ProblemNote(text: note.text)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .done)
                    Text(note.text).foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
            }
            if !note.left.isEmpty { ActivityLeftView(left: note.left).padding(.leading, 23) }
        }
    }
}

/// What an undo left as it is, with what stood there before, so that the owner can put it back by hand.
private struct ActivityLeftView: View {
    let left: [ActivityLeftOver]
    @State private var showsAll = false

    private static let first = 3

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(showsAll ? left : Array(left.prefix(Self.first))) { over in
                VStack(alignment: .leading, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        if let name = over.name { Text(name).foregroundStyle(Palette.ink) }
                        Text(over.text).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                    .accessibilityElement(children: .combine)
                    ForEach(over.texts, id: \.field) { part in
                        ActivityBeforeView(name: part.name, text: part.before ?? "")
                    }
                }
            }
            if !showsAll, left.count > Self.first {
                Button("\(left.count - Self.first) more") { showsAll = true }
                    .buttonStyle(.quiet)
                    .accessibilityLabel("Show \(left.count - Self.first) more that were not put back")
            }
        }
    }
}

/// One text as it was before eido changed it.
private struct ActivityBeforeView: View {
    let name: String
    let text: String
    @State private var isWhole = false

    var body: some View {
        let shown = ApprovalText.visible(text)
        let start = isWhole ? nil : ApprovalText.excerpt(shown, characters: 300)?.start
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text("The \(name) before").font(.caption).foregroundStyle(Palette.muted)
                ForEach(Array((start.map { [$0] } ?? ApprovalText.pieces(shown)).enumerated()), id: \.offset) { _, piece in
                    Text(verbatim: piece).font(.subheadline).foregroundStyle(Palette.ink)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 10))
            .accessibilityElement(children: .combine)
            RowOrStack {
                PrivateCopyButton(title: "Copy", text: text)
                if start != nil { Button("Show all") { isWhole = true }.buttonStyle(.quiet) }
            }
        }
    }
}

extension ActivityChanges {
    convenience init(_ session: Session) {
        self.init(gate: session.gate, changed: { session.changed() }, refused: session.refused)
    }
}

extension View {
    /// Says each new note aloud, as it can appear away from where VoiceOver is.
    func announces(_ changes: ActivityChanges) -> some View {
        onChange(of: changes.notes) { old, new in
            for (id, note) in new where old[id] != note {
                AccessibilityNotification.Announcement(note.spoken).post()
            }
        }
    }
}
