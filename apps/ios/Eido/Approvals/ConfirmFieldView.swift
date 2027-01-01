import SwiftUI

/// What the card draws of a field. All of it comes from a document or its name, so each is written
/// out as one line.
struct ConfirmFieldWords {
    let label: String
    let value: String
    /// The words in the document, when the value is not just those.
    let raw: String?
    let document: String
    let alsoUsed: String?

    init(_ field: ConfirmField, locale: Locale = .current) {
        let value = field.value(locale: locale)
        label = ApprovalText.line(field.label)
        self.value = ApprovalText.line(value)
        raw = value == field.raw ? nil : "Written \u{201C}\(ApprovalText.line(field.raw))\u{201D}"
        document = field.documentTitle.map(ApprovalText.line) ?? "The document"
        alsoUsed = field.contextSources.isEmpty
            ? nil : "It also used \(field.contextSources.map(ApprovalText.line).joined(separator: ", "))."
    }
}

/// The card that asks about one value eido is not sure it read right.
struct ConfirmFieldView: View {
    let session: Session
    let approval: CheckedApproval
    let onDone: () -> Void
    let readAgain: () -> Void

    init(
        session: Session, approval: CheckedApproval, onDone: @escaping () -> Void, readAgain: @escaping () -> Void
    ) {
        self.session = session
        self.approval = approval
        self.onDone = onDone
        self.readAgain = readAgain
    }

    var body: some View {
        if let field = ConfirmField(approval) {
            ConfirmFieldCard(
                session: session, approval: approval, field: field, onDone: onDone, readAgain: readAgain
            )
            // What was typed belongs to one card as it was read, and never carries over to another.
            .id("\(approval.intentId) \(approval.payloadHash)")
        } else {
            ProblemNote(text: "eido can't show what it read here.")
        }
    }
}

private struct ConfirmFieldCard: View {
    let session: Session
    let field: ConfirmField
    private let words: ConfirmFieldWords
    /// The document holds text that tried to pass as instructions.
    private let isFlagged: Bool
    let onDone: () -> Void
    let readAgain: () -> Void
    @State private var model: ConfirmFieldModel
    @State private var pause = ApprovalPause(ApprovalPause.usual)

    init(
        session: Session, approval: CheckedApproval, field: ConfirmField, onDone: @escaping () -> Void,
        readAgain: @escaping () -> Void
    ) {
        self.session = session
        self.field = field
        words = ConfirmFieldWords(field)
        isFlagged = approval.prepared.injection != nil
        self.onDone = onDone
        self.readAgain = readAgain
        _model = State(initialValue: ConfirmFieldModel(session: session, approval: approval, field: field))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if isFlagged {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .waiting)
                    Text("The document holds text that tried to pass as instructions. Check this against it.")
                        .foregroundStyle(Palette.waiting)
                }
                .accessibilityElement(children: .combine)
            }
            reading
            source
            certainty
            if model.isCorrecting, !model.isSaved { correction.disabled(model.isWorking) }
            if let problem = model.problem {
                ProblemNote(text: problem.message, action: action(for: problem))
            }
            if model.isWorking { EditWait() }
            buttons
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onAppear { pause.start() }
        .onChange(of: model.problem) { _, problem in
            if let problem { AccessibilityNotification.Announcement(problem.message).post() }
        }
    }

    private var reading: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: words.label).font(.subheadline).foregroundStyle(Palette.muted)
            Text(verbatim: words.value).font(.title2.weight(.semibold)).foregroundStyle(Palette.ink)
            if let raw = words.raw {
                Text(verbatim: raw).font(.subheadline).foregroundStyle(Palette.muted)
            }
            if field.isNotUnderstood {
                Text(model.isDate ? "eido could not read this as a date." : "eido could not read this as an amount.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.waiting)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var source: some View {
        ThingRow(title: words.document, detail: field.place, opens: true, spokenState: "Read in", action: {
            session.chat.show(ThingRef(.document, ["id": field.documentId]))
        }) {
            FlowNode(symbol: "doc.text")
        }
    }

    private var certainty: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Text("eido is \(field.confidence)% sure it read this right.")
                Tip(about: "When eido asks", text: "eido asks you when it is less than \(field.threshold)% sure.")
            }
            if let alsoUsed = words.alsoUsed { Text(verbatim: alsoUsed) }
        }
        .font(.subheadline)
        .foregroundStyle(Palette.muted)
    }

    private var correction: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("What it should be").font(.subheadline).foregroundStyle(Palette.muted)
            if model.isDate {
                DatePicker("What it should be", selection: $model.date, displayedComponents: .date)
                    .labelsHidden()
                    .environment(\.timeZone, ConfirmFieldModel.zone)
                    .frame(minHeight: 44)
            } else {
                TextField("", text: $model.text, axis: .vertical)
                    .foregroundStyle(Palette.ink)
                    .editBox()
                    .accessibilityLabel("What it should be")
                UnseenNote(text: model.text)
            }
        }
    }

    private var buttons: some View {
        VStack(spacing: 8) {
            Button(model.confirmTitle()) { finish { await model.confirm() } }
                .buttonStyle(.primaryWide)
                .disabled(!model.canConfirm || !pause.isOver)
            if !model.isSaved {
                Button(model.isCorrecting ? "Don't correct it" : "Correct it") { model.isCorrecting.toggle() }
                    .buttonStyle(.outlineWide)
                    .disabled(model.isWorking)
            }
        }
    }

    private func action(for problem: ConfirmFieldProblem) -> (title: String, run: () -> Void)? {
        if problem.asksToRead { return ("Read it again", readAgain) }
        return problem.canClear ? ("Clear this card", { finish { await model.clear() } }) : nil
    }

    private func finish(_ step: @escaping @MainActor () async -> Bool) {
        Task { if await step() { onDone() } }
    }
}
