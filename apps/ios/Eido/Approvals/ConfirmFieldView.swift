import SwiftUI

/// The card that asks about one value eido is not sure it read right.
struct ConfirmFieldView: View {
    let session: Session
    let approval: CheckedApproval
    let onDone: () -> Void

    init(session: Session, approval: CheckedApproval, onDone: @escaping () -> Void) {
        self.session = session
        self.approval = approval
        self.onDone = onDone
    }

    var body: some View {
        if let field = ConfirmField(approval) {
            ConfirmFieldCard(session: session, approval: approval, field: field, onDone: onDone)
                // What was typed belongs to one card and never carries over to the next.
                .id(approval.intentId)
        } else {
            ProblemNote(text: "eido can't show what it read here.")
        }
    }
}

private struct ConfirmFieldCard: View {
    let session: Session
    let field: ConfirmField
    /// The document holds text that tried to pass as instructions.
    private let isFlagged: Bool
    let onDone: () -> Void
    @State private var model: ConfirmFieldModel

    init(session: Session, approval: CheckedApproval, field: ConfirmField, onDone: @escaping () -> Void) {
        self.session = session
        self.field = field
        isFlagged = approval.prepared.injection != nil
        self.onDone = onDone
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
                ProblemNote(text: problem.message, action: problem.canClear ? clear : nil)
            }
            if model.isWorking { EditWait() }
            buttons
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: model.problem) { _, problem in
            if let problem { AccessibilityNotification.Announcement(problem.message).post() }
        }
    }

    private var reading: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(field.label).font(.subheadline).foregroundStyle(Palette.muted)
            Text(verbatim: field.value()).font(.title2.weight(.semibold)).foregroundStyle(Palette.ink)
            if field.value() != field.raw {
                Text("Written \u{201C}\(field.raw)\u{201D}").font(.subheadline).foregroundStyle(Palette.muted)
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
        ThingRow(title: field.documentTitle ?? "The document", detail: field.place, opens: true, spokenState: "Read in", action: {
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
            if !field.contextSources.isEmpty {
                Text("It also used \(field.contextSources.joined(separator: ", ")).")
            }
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
            }
        }
    }

    private var buttons: some View {
        VStack(spacing: 8) {
            Button(model.confirmTitle()) { finish { await model.confirm() } }
                .buttonStyle(.primaryWide)
                .disabled(!model.canConfirm)
            if !model.isSaved {
                Button(model.isCorrecting ? "Don't correct it" : "Correct it") { model.isCorrecting.toggle() }
                    .buttonStyle(.outlineWide)
                    .disabled(model.isWorking)
            }
        }
    }

    private var clear: (title: String, run: () -> Void) {
        ("Clear this card", { finish { await model.clear() } })
    }

    private func finish(_ step: @escaping @MainActor () async -> Bool) {
        Task { if await step() { onDone() } }
    }
}
