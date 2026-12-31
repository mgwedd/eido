import SwiftUI

/// The sheet where the owner changes a proposal. Saving approves nothing: the gate keeps the change
/// as a new proposal, and `onSaved` gets that one to show in full before Face ID.
struct ApprovalEditor: View {
    let session: Session
    let onSaved: (CheckedApproval) -> Void
    @State private var model: EditModel
    @State private var asksToDrop = false
    @Environment(\.dismiss) private var dismiss

    init(session: Session, approval: CheckedApproval, onSaved: @escaping (CheckedApproval) -> Void) {
        self.session = session
        self.onSaved = onSaved
        _model = State(initialValue: EditModel(session: session, approval: approval))
    }

    /// Closing now would lose something the owner could still save.
    private var hasUnsaved: Bool { model.hasEdits && !model.isLocked }

    var body: some View {
        NavigationStack {
            ReadingPage(place: "form") {
                VStack(alignment: .leading, spacing: 24) {
                    ForEach(EditSection.of(model.fields)) { section in
                        EditSectionView(model: model, section: section)
                    }
                    .disabled(model.isSaving || model.isLocked)
                    outcome
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } foot: {
                foot
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.background)
            .demoMark(session.isDemo)
            .navigationTitle("Edit")
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(model.isLocked ? "Close" : "Cancel", action: close).disabled(model.isSaving)
                }
            }
        }
        // The pickers show the same clock the form reads.
        .environment(\.timeZone, model.zone)
        .interactiveDismissDisabled(model.isSaving || hasUnsaved)
        .confirmationDialog("Drop your changes?", isPresented: $asksToDrop, titleVisibility: .visible) {
            Button("Drop them", role: .destructive) { dismiss() }
            Button("Keep editing", role: .cancel) {}
        }
        .onChange(of: model.refusal) { _, refusal in
            if let refusal { AccessibilityNotification.Announcement(refusal.message).post() }
        }
    }

    @ViewBuilder
    private var outcome: some View {
        if let refusal = model.refusal {
            ProblemNote(text: refusal.message, action: retry)
        }
        if let saved = model.savedDifferently {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .waiting)
                    Text("eido saved this, but not exactly as you wrote it.").foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
                Button("Read it") { finish(saved) }.buttonStyle(.primary)
            }
        }
    }

    private var retry: (title: String, run: () -> Void)? {
        guard model.refusal?.canRetry == true, model.canSave else { return nil }
        return ("Retry", { save() })
    }

    private var foot: some View {
        VStack(spacing: 8) {
            if model.isSaving { EditWait() }
            Button("Save", action: save)
                .buttonStyle(.primaryWide)
                .disabled(!model.canSave)
            Text("Saving approves nothing. You read it in full first.")
                .font(.footnote)
                .foregroundStyle(Palette.muted)
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .background(Palette.background)
        .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1) }
    }

    private func save() {
        Task {
            if let saved = await model.save() { finish(saved) }
        }
    }

    /// The caller hears first, so it already shows the new proposal when the cards read again.
    private func finish(_ saved: CheckedApproval) {
        onSaved(saved)
        session.changed()
        dismiss()
    }

    private func close() {
        if hasUnsaved { asksToDrop = true } else { dismiss() }
    }
}

/// The wait for an answer to something the owner sent, which says so when it takes long.
struct EditWait: View {
    @State private var isSlow = false

    var body: some View {
        LoadingNote(isSlow: isSlow)
            .task {
                try? await Task.sleep(for: .seconds(3))
                if !Task.isCancelled { isSlow = true }
            }
    }
}

/// Neighbouring fields that belong together, under one heading.
struct EditSection: Identifiable, Equatable {
    let id: Int
    let group: EditField.Group?
    var fields: [EditField]

    static func of(_ fields: [EditField]) -> [EditSection] {
        fields.reduce(into: [EditSection]()) { sections, field in
            if let last = sections.indices.last, field.group != nil, sections[last].group == field.group {
                sections[last].fields.append(field)
            } else {
                sections.append(EditSection(id: sections.count, group: field.group, fields: [field]))
            }
        }
    }
}

private struct EditSectionView: View {
    let model: EditModel
    let section: EditSection

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if section.group == .domains {
                VStack(alignment: .leading, spacing: 4) {
                    Text("How eido counts each domain")
                        .font(.headline)
                        .foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("Once you approve this, eido keeps your answer for later emails there.")
                        .font(.footnote)
                        .foregroundStyle(Palette.muted)
                }
            }
            ForEach(section.fields) { field in EditFieldView(model: model, field: field) }
        }
    }
}
