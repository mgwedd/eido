import SwiftUI

/// What the other AI wrote, and the same with the owner's details back in it.
struct CleanAnswer: View {
    @Bindable var model: CleanModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PartTitle(text: "The answer")
            CleanField(prompt: "Paste what the other AI wrote", text: $model.answer)
            CleanButtons {
                CleanPaste { model.answer = $0 }
                if !model.answer.isEmpty { Button("Clear") { model.answer = "" }.buttonStyle(.outline) }
            }
            if model.isAnswerTooLong {
                Text("Answers are limited to \(CleanModel.maximumLength) characters.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.stopped)
            }
            if let problem = model.restoreProblem {
                ProblemNote(
                    text: problem == .offline
                        ? "Can't reach your Mac, and only your Mac can put the details back. The answer is still here."
                        : "Your Mac could not put the details back. The answer is still here.",
                    action: ("Retry", { model.restoreAgain() }))
            }
            if model.isRestoring { WaitNote() }
            if let restored = model.restored { CleanRestoredView(model: model, restored: restored) }
        }
    }
}

private struct CleanRestoredView: View {
    let model: CleanModel
    let restored: CleanRestored

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if restored.pick { CleanPick(model: model) }
            others
            asks
            VStack(alignment: .leading, spacing: 8) {
                PartTitle(text: "With your details")
                // Not selectable: the system's own Copy would send the details to other devices.
                Text(drawn)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
                    .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.border) }
                Button(
                    model.isAnswerCopied ? "Copied" : "Copy with your details",
                    systemImage: model.isAnswerCopied ? "checkmark" : "doc.on.doc"
                ) { model.copyAnswer() }
                .buttonStyle(.primary)
                if model.isAnswerCopied {
                    Text(verbatim: SystemPasteboard.privateNote)
                        .font(.subheadline)
                        .foregroundStyle(Palette.muted)
                }
            }
            rows(CleanAnswerText.notes(on: restored))
            let left = CleanAnswerText.left(in: restored)
            if !left.isEmpty {
                DisclosureGroup {
                    rows(left)
                } label: {
                    Text(left.count == 1 ? "1 left as it came" : "\(left.count) left as they came").leadingLines()
                }
                    .foregroundStyle(Palette.ink)
                    .tint(Palette.muted)
                    .frame(minHeight: 44)
                    .multilineTextAlignment(.leading)
            }
        }
    }

    /// Other saved texts the answer names, each let in only by a press.
    private var others: some View {
        ForEach(restored.others) { share in
            Button {
                model.putBack(share.letters)
            } label: {
                Text(verbatim: CleanAnswerText.putBack(share)).multilineTextAlignment(.leading)
            }
            .buttonStyle(.outline)
        }
    }

    /// Details that came back lie on a darker ground; what stayed as it came is underlined.
    private var drawn: AttributedString {
        var text = AttributedString()
        for piece in restored.pieces {
            var part = AttributedString(piece.kind == .ask ? piece.raw : piece.text)
            part.foregroundColor = Palette.ink
            switch piece.kind {
            case .text:
                break
            case .back:
                part.backgroundColor = Palette.well
            case .ask:
                part.underlineStyle = Text.LineStyle(pattern: .dash, color: Palette.waiting)
                part.foregroundColor = Palette.waiting
            case .left:
                part.underlineStyle = Text.LineStyle(pattern: .solid, color: Palette.stopped)
            }
            text.append(part)
        }
        return text
    }

    /// Near misses: the owner says whether each is the detail it looks like.
    private var asks: some View {
        ForEach(restored.pieces.indices, id: \.self) { index in
            let piece = restored.pieces[index]
            if piece.kind == .ask, piece.standIn != nil {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        StateDot(state: .waiting)
                        Text(verbatim: "Is “\(ApprovalText.line(piece.raw))” meant to be \(ApprovalText.line(piece.text))?").foregroundStyle(Palette.ink)
                    }
                    .accessibilityElement(children: .combine)
                    Button("Yes, put it back") { model.accept(index) }.buttonStyle(.outline)
                }
            }
        }
    }

    @ViewBuilder
    private func rows(_ lines: [CleanAnswerText.Note]) -> some View {
        if !lines.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(lines.indices, id: \.self) { index in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        StateDot(state: lines[index].state)
                        Text(verbatim: lines[index].text).foregroundStyle(Palette.ink)
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }
}

/// Which saved text was it? Asked when no stand-in kept its letters.
private struct CleanPick: View {
    let model: CleanModel

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            PartTitle(text: "Which text was it?")
            Loaded(loader: model.saved) { shares in
                if shares.isEmpty {
                    EmptyNote(text: "No saved text is left, so these can't come back.")
                } else {
                    ThingRows {
                        ForEach(shares) { share in
                            ThingRow(
                                title: CleanText.name(share.preview, count: share.count),
                                detail: LibraryDate.moment(share.savedAt).map { "Shared \($0)" },
                                action: { model.pick(share.letters) }
                            ) {
                                Image(systemName: "text.badge.checkmark").foregroundStyle(Palette.muted)
                            }
                        }
                    }
                }
            }
        }
    }
}

/// What to say about an answer that came back.
enum CleanAnswerText {
    struct Note: Equatable {
        let state: FlowState
        let text: String
    }

    /// "Put back Kai Mercer, $60 too, shared Dec 21"
    static func putBack(
        _ share: CleanShare, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> String {
        let day = LibraryDate.day(share.savedAt, now: now, locale: locale, timeZone: timeZone)
        return "Put back \(CleanText.name(share.preview, count: share.count)) too" + (day.map { ", shared \($0)" } ?? "")
    }

    /// Each stretch that stayed as it came, once, with why. A deleted text has a note of its own.
    static func left(in restored: CleanRestored) -> [Note] {
        var said: Set<String> = []
        return restored.pieces.compactMap { piece in
            guard piece.kind == .left, piece.why != "gone", said.insert(piece.raw).inserted else { return nil }
            let state: FlowState = piece.why == "figure" || piece.why == "other" ? .waiting : .stopped
            return Note(state: state, text: "“\(ApprovalText.line(piece.raw))” \(CleanText.why(piece.why))")
        }
    }

    static func notes(
        on restored: CleanRestored, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> [Note] {
        func day(_ text: String) -> String {
            LibraryDate.day(text, now: now, locale: locale, timeZone: timeZone) ?? "an earlier day"
        }
        var notes: [Note] = restored.found.map { text in
            let shared = text.savedAt.map { "shared \(day($0))" } ?? "the one above"
            return Note(state: .done, text: "\(CleanText.name(text.preview, count: text.preview.count)), \(shared). \(text.back) put back.")
        }
        notes += restored.gone.map {
            Note(state: .stopped, text: "The text you shared \(day($0.savedAt)) was deleted \(day($0.deletedAt)), so its details can't come back.")
        }
        if !restored.unused.isEmpty {
            notes.append(Note(state: .done, text: "Not mentioned: \(restored.unused.map(ApprovalText.line).joined(separator: ", "))."))
        }
        return notes
    }
}

/// The saved ways back. Each goes by itself after its days, or at once when the owner deletes it.
struct CleanSaved: View {
    let model: CleanModel
    @State private var isOpen = false
    @State private var leaving: CleanShare?

    var body: some View {
        if let shares = model.saved.value, !shares.isEmpty {
            DisclosureGroup(isExpanded: $isOpen) {
                ThingRows { ForEach(shares) { row($0) } }
            } label: {
                Text(verbatim: shares.count == 1 ? "1 saved text" : "\(shares.count) saved texts")
                    .foregroundStyle(Palette.ink)
                    .leadingLines()
                    .frame(minHeight: 44)
            }
            .tint(Palette.muted)
            .multilineTextAlignment(.leading)
            .confirmationDialog(
                "Delete the way back?", isPresented: isLeaving, titleVisibility: .visible, presenting: leaving
            ) { share in
                Button("Delete it", role: .destructive) { Task { await model.delete(share.letters) } }
            } message: { _ in
                Text("An answer to that text can then never get its details back.")
            }
        } else if let problem = model.saved.problem, model.problem == nil {
            ProblemNote(
                text: "Your saved texts: \(problem.message)",
                action: ("Retry", { Task { await model.saved.refresh() } }))
        }
        if let problem = model.deleteProblem {
            ProblemNote(text: problem, action: ("Look again", { Task { await model.saved.refresh() } }))
        }
    }

    private var isLeaving: Binding<Bool> {
        Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } })
    }

    private func row(_ share: CleanShare) -> some View {
        let dates = [
            LibraryDate.day(share.savedAt).map { "Shared \($0)" },
            LibraryDate.day(share.expiresAt).map { "goes \($0)" },
        ]
        return ThingRow(
            title: CleanText.name(share.preview, count: share.count),
            detail: dates.compactMap { $0 }.joined(separator: ", "),
            leading: { Image(systemName: "text.badge.checkmark").foregroundStyle(Palette.muted) },
            trailing: {
                Button("Delete") { leaving = share }
                    .buttonStyle(.quiet)
                    .accessibilityLabel(Text(verbatim: "Delete \(CleanText.name(share.preview, count: share.count))"))
            })
    }
}
