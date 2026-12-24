import SwiftUI

/// "Clean a text": hide private details, share the rest, and put the details back in the answer.
struct CleanCard: View {
    let session: Session
    let size: ThingSize

    var body: some View {
        let model = session.clean
        switch size {
        case .card:
            CleanBoard(model: model, session: session)
        case .full:
            ScrollView { CleanBoard(model: model, session: session).padding(20) }
                .scrollDismissesKeyboard(.interactively)
        }
    }
}

private struct CleanBoard: View {
    @Bindable var model: CleanModel
    let session: Session
    @State private var showsAnswer = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if model.isEditing || model.isBlank {
                CleanEditor(model: model, isDemo: session.isDemo)
            } else {
                CleanResult(model: model)
            }
            if showsAnswer || !model.answer.isEmpty {
                CleanAnswer(model: model)
            } else {
                Button("Put details back in an answer") { showsAnswer = true }.buttonStyle(.outline)
            }
            CleanSaved(model: model)
        }
        .reads(model.saved, in: session)
    }
}

/// The text to clean, typed or pasted.
private struct CleanEditor: View {
    @Bindable var model: CleanModel
    let isDemo: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            CleanField(prompt: "Paste or type a text", text: $model.text)
            if model.isTooLong {
                Text("Texts are limited to \(CleanModel.maximumLength) characters.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.stopped)
            }
            CleanButtons {
                Button("Clean it") { model.isEditing = false }
                    .buttonStyle(.primary)
                    .disabled(model.isBlank || model.isTooLong)
                CleanPaste { model.paste($0) }
                if isDemo, model.isBlank {
                    Button("Use the example") { model.paste(DemoClean.example) }.buttonStyle(.outline)
                }
            }
        }
    }
}

/// The text with its stand-ins, the dial over it and what to do with it under it.
private struct CleanResult: View {
    @Bindable var model: CleanModel

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if model.isCurrent {
                let pieces = model.pieces
                CleanDial(model: model, hidden: CleanText.standIns(in: pieces).count)
                CleanFlow(model: model)
                CleanCheckNote(model: model)
                CleanShelf(model: model, pieces: pieces)
                CleanWordField(model: model)
            } else {
                // Shown as it was typed until the Mac has looked at it, so it is never lost.
                Text(verbatim: model.text).foregroundStyle(Palette.muted)
                CleanCheckNote(model: model)
            }
            CleanCopy(model: model)
            CleanButtons {
                Button("Edit the text") { model.isEditing = true }.buttonStyle(.outline)
                Button("Another text") {
                    model.replace(with: "")
                    model.isEditing = true
                }
                .buttonStyle(.outline)
                if model.hasTaps { Button("Undo my taps") { model.undoTaps() }.buttonStyle(.quiet) }
            }
        }
    }
}

/// How far the check is, and what it could not do.
private struct CleanCheckNote: View {
    let model: CleanModel

    var body: some View {
        if let problem = model.problem {
            ProblemNote(
                text: problem == .offline
                    ? "Can't reach your Mac, and only your Mac can find what is private. Your text is still here."
                    : "Your Mac could not check this text. Your text is still here.",
                action: ("Try again", { model.checkAgain() }))
        } else if model.isChecking {
            HStack(spacing: 10) {
                ProgressView()
                Text(model.isCurrent ? "Your Mac is looking for names" : "Your Mac is checking the text")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            }
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
        } else if model.names == .someMissed {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .waiting)
                    Text("Names may be missed. Read it once before you share it.").foregroundStyle(Palette.waiting)
                }
                .accessibilityElement(children: .combine)
                Button("Look for names again") { model.checkAgain() }.buttonStyle(.outline)
            }
        } else if model.isCurrent {
            HStack(spacing: 0) {
                Text("Tap a word to hide or show it").font(.subheadline).foregroundStyle(Palette.muted)
                Tip(about: "What cleaning can't hide",
                    text: "The story itself can still give someone away. Read it once before you share it.")
            }
        }
    }
}

/// Hides words nobody found private.
private struct CleanWordField: View {
    let model: CleanModel
    @State private var word = ""
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if typeSize.isAccessibilitySize { FieldPrompt(text: "Hide another word") }
            HStack(spacing: 8) {
                TextField("Hide another word", text: $word)
                    .foregroundStyle(Palette.ink)
                    .autocorrectionDisabled()
                    .submitLabel(.done)
                    .onSubmit { hide() }
                    .frame(minHeight: 44)
                    .padding(.horizontal, 14)
                    .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
                    .onChange(of: word) { if !word.isEmpty { model.wordProblem = nil } }
                Button("Hide") { hide() }
                    .buttonStyle(.outline)
                    .disabled(word.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let problem = model.wordProblem {
                Text(verbatim: problem).font(.subheadline).foregroundStyle(Palette.stopped)
            }
        }
    }

    private func hide() {
        if model.hide(word) { word = "" }
    }
}

/// Copying, and how long the way back is kept.
private struct CleanCopy: View {
    @Bindable var model: CleanModel

    private var isCopied: Bool {
        switch model.copied {
        case .yes, .plain: true
        case .failed, nil: false
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(isCopied ? "Copied" : "Copy clean text", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                Task { await model.copy() }
            }
            .buttonStyle(.primaryWide)
            .disabled(!model.canCopy)
            Picker("Keep the way back", selection: $model.days) {
                Text("Keep the way back for 1 day").tag(Int?.some(1))
                Text("Keep the way back for 7 days").tag(Int?.some(7))
                Text("Keep the way back for 30 days").tag(Int?.some(30))
                Text("Don't keep the way back").tag(Int?.none)
            }
            .pickerStyle(.menu)
            .tint(Palette.secondary)
            .frame(minHeight: 44)
            switch model.copied {
            case .yes(let days):
                Text(verbatim: Self.note(days)).font(.subheadline).foregroundStyle(Palette.muted)
            case .plain:
                Text("Nothing in this text needs a way back.").font(.subheadline).foregroundStyle(Palette.muted)
            case .failed(let reason):
                ProblemNote(text: reason, action: ("Copy again", { Task { await model.copy() } }))
            case nil:
                EmptyView()
            }
        }
    }

    static func note(_ days: Int?) -> String {
        guard let days else { return "The way back is not saved. It lasts while eido stays unlocked and this text stays here." }
        return "Your Mac keeps the way back for \(days == 1 ? "1 day" : "\(days) days")."
    }
}

// MARK: Shared pieces

/// A field for a long text. It grows with it.
struct CleanField: View {
    let prompt: String
    @Binding var text: String

    var body: some View {
        TextField(prompt, text: $text, axis: .vertical)
            .lineLimit(4...14)
            .foregroundStyle(Palette.ink)
            .autocorrectionDisabled()
            .padding(14)
            .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
    }
}

/// The system's own paste button, so no question about the clipboard comes up. It always draws its
/// words in white, so it is dark in both looks.
struct CleanPaste: View {
    let paste: @MainActor (String) -> Void

    var body: some View {
        PasteButton(payloadType: String.self) { @Sendable [paste] texts in
            guard let text = texts.first else { return }
            Task { @MainActor in paste(text) }
        }
        .buttonBorderShape(.roundedRectangle(radius: 12))
        .controlSize(.large)
        .tint(Palette.ink)
        .environment(\.colorScheme, .light)
        .padding(1)
        .background(Palette.controlBorder, in: RoundedRectangle(cornerRadius: 13))
    }
}

/// Buttons side by side, or one under the other when they don't fit.
struct CleanButtons<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        RowOrStack { content }
    }
}
