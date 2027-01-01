import SwiftUI

/// What was written and answered on this iPhone, each with what became of it. Reading it takes a Face ID
/// of its own.
struct AwayOutboxPage: View {
    let away: AwayModel
    /// It stands over the chat and not in the copy, so what is changed is written over it.
    var isAlone = false
    @State private var trouble: String?

    private var outbox: PocketOutbox { away.pocket.outbox }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if outbox.isLost {
                    lost
                } else if !outbox.isOpen, outbox.count > 0 {
                    closed
                } else {
                    entries
                }
                if let trouble { Text(verbatim: trouble).foregroundStyle(Palette.secondary) }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
            .settles(on: outbox.entries)
        }
        .sheet(item: writing) { AwayWritingView(writing: $0, away: away) }
    }

    private var writing: Binding<AwayWriting?> {
        Binding(get: { isAlone ? away.writing : nil }, set: { if isAlone { away.writing = $0 } })
    }

    private var lost: some View {
        VStack(alignment: .leading, spacing: 12) {
            ProblemNote(text: PocketWords.lostOutbox, detail: "Your Mac never got what was still on its way.")
            Button("Clear it", action: outbox.clearLost).buttonStyle(.outline)
        }
    }

    private var closed: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(outbox.count == 1 ? "1 thing is in here, sealed." : "\(outbox.count) things are in here, sealed.")
                .foregroundStyle(Palette.ink)
            WorkButton(
                title: "Open with \(Biometry.here.name)", isWorking: outbox.isOpening, style: .primary,
                symbol: Biometry.here.symbol
            ) {
                Task { await open() }
            }
            .tint(Palette.background)
            .disabled(outbox.isOpening)
        }
    }

    @ViewBuilder
    private var entries: some View {
        if outbox.entries.isEmpty, outbox.unreadable == 0 {
            EmptyNote(text: "Nothing you wrote here is left.", isDone: true)
        }
        ForEach(outbox.entries) { entry in
            OutboxEntryView(entry: entry, away: away) { trouble = $0 }
        }
        if outbox.unreadable > 0 {
            ProblemNote(
                text: outbox.unreadable == 1 ? "1 thing can't be read any more." : "\(outbox.unreadable) things can't be read any more.",
                action: ("Clear them", { outbox.clearUnreadable() }))
        }
        if outbox.pending > 0 {
            HStack(spacing: 2) {
                Text("Kept sealed until your Mac has it.").font(.footnote).foregroundStyle(Palette.muted)
                Tip(about: "About what is kept here", text: PocketWords.staysHere)
            }
        }
    }

    private func open() async {
        trouble = nil
        do {
            try await outbox.open()
        } catch {
            trouble = PocketWords.trouble(error)
            return
        }
        if away.isMacThere { await away.send() }
    }
}

/// One thing in the outbox: what it is, how it stands, and what can still be done about it.
private struct OutboxEntryView: View {
    let entry: PocketEntry
    let away: AwayModel
    let tell: (String?) -> Void
    @State private var asksToTakeBack = false

    private var outbox: PocketOutbox { away.pocket.outbox }
    private var isDraft: Bool { entry.decision == nil }

    var body: some View {
        let words = PocketStateWords(entry)
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                StateDot(state: words.state, isOpen: words.isOpen)
                VStack(alignment: .leading, spacing: 4) {
                    AddressText(entry.title, keepsParts: true).foregroundStyle(Palette.ink)
                    Text(verbatim: words.line)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(words.state == .done ? Palette.secondary : words.state.color)
                    if let more = words.more { Text(verbatim: more).font(.subheadline).foregroundStyle(Palette.secondary) }
                    Text(verbatim: PocketWords.sentence(entry.writtenAt)).font(.footnote).foregroundStyle(Palette.muted)
                }
                .multilineTextAlignment(.leading)
            }
            .accessibilityElement(children: .combine)
            actions
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.border) }
        .confirmationDialog("Take it back?", isPresented: $asksToTakeBack, titleVisibility: .visible) {
            Button("Take it back", role: .destructive, action: remove)
        } message: {
            Text(isDraft ? "What you wrote is gone then." : "Your Mac never hears of your answer, and it goes on waiting.")
        }
    }

    @ViewBuilder
    private var actions: some View {
        switch entry.state {
        case .kept:
            RowOrStack {
                if isDraft, !entry.hasLeft { Button("Change", action: change).buttonStyle(.outline) }
                Button("Take it back") { asksToTakeBack = true }.buttonStyle(.outline)
            }
        case .needsChoice(let choice):
            VStack(alignment: .leading, spacing: 8) {
                ForEach(choice.options, id: \.value) { option in
                    Button(ApprovalText.line(option.label)) { choose(option.value) }.buttonStyle(.outlineWide)
                }
                Button("Take it back") { asksToTakeBack = true }.buttonStyle(.quiet).padding(.leading, -10)
            }
        case .sending, .mayHaveRun(canAsk: true):
            // It has left, so nothing here can change it.
            EmptyView()
        case .proposed(let proposed):
            RowOrStack {
                if away.isMacThere { Button("Review") { away.review(proposed.intentId) }.buttonStyle(.outline) }
                clear
            }
        case .replaced(let next):
            RowOrStack {
                if let next, away.isMacThere { Button("See the new one") { away.review(next) }.buttonStyle(.outline) }
                clear
            }
        case .notRun:
            RowOrStack {
                if let intent = entry.decision?.intentId, away.isMacThere {
                    Button("Decide it again") { away.review(intent) }.buttonStyle(.outline)
                }
                clear
            }
        case .mayHaveRun, .done, .turnedDownElsewhere, .approvedElsewhere, .lapsed, .refused:
            clear
        }
    }

    private var clear: some View { Button("Clear", action: remove).buttonStyle(.outline) }

    private func change() {
        tell(nil)
        away.writing = AwayWriting(changing: entry)
    }

    private func choose(_ value: String) {
        tell(nil)
        do {
            try outbox.choose(value, for: entry.id)
        } catch {
            tell(PocketWords.notKept(error))
            return
        }
        if away.isMacThere { Task { await away.send() } }
    }

    private func remove() {
        do {
            try outbox.remove(entry.id)
            tell(nil)
        } catch {
            tell(PocketWords.notKept(error))
        }
    }
}
