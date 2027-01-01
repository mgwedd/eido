import SwiftUI

/// "Routines": what an assistant suggests, then the owner's own, each with how it stands. A routine
/// is written and reworded in the chat or on the Mac; here it is turned on, paused and deleted.
struct RoutinesCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: RoutinesModel
    @State private var deleting: String?

    init(session: Session, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: RoutinesModel(session: session))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let failure = model.failure { ProblemNote(text: failure) }
            Loaded(loader: model.gate, others: [model.core], rows: 2) { view in content(view) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .reads(model.gate, in: session)
        .reads(model.core, in: session)
    }

    @ViewBuilder
    private func content(_ view: GateRoutines) -> some View {
        if !view.verified {
            ProblemNote(text: "Your Mac couldn\u{2019}t check your routines, so none of them runs.", isWarning: true)
        }
        if view.routines.isEmpty, view.suggested.isEmpty {
            Text("No routines yet. Ask in the chat for something to happen again and again.")
                .foregroundStyle(Palette.muted)
        } else {
            let shown = size == .full ? view.routines : Array(view.routines.prefix(3))
            ThingRows {
                ForEach(view.suggested, id: \.id) { suggestion in row(suggestion, view) }
                ForEach(shown) { held in row(held.routine, view) }
            }
            if shown.count < view.routines.count {
                Text("There are \(view.routines.count - shown.count) more. Open this full size to see them.")
                    .modifier(Aside())
            }
        }
    }

    private func words(_ routine: JSONValue) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            AddressText(ApprovalText.line(routine["name"]?.string ?? "Routine")).foregroundStyle(Palette.ink)
            if let sentence = RoutineWords.sentence(routine) {
                AddressText(sentence).font(.subheadline).foregroundStyle(Palette.secondary)
            }
        }
    }

    private func row(_ suggestion: GateRoutines.Suggestion, _ view: GateRoutines) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            words(suggestion.routine)
            if let filledIn = suggestion.filledIn {
                Text(verbatim: filledIn).font(.subheadline).foregroundStyle(Palette.ink)
            }
            Text("Claude suggests it. Nothing runs until you turn it on.").modifier(Aside())
            RowOrStack(spacing: 8, stackSpacing: 8) {
                Button("Turn on") { Task { await model.accept(suggestion) } }
                    .buttonStyle(.outline)
                    // Never turned on where the app cannot say what it does.
                    .disabled(!view.verified || model.isSaving || RoutineWords.sentence(suggestion.routine) == nil)
                Button("Not now") { Task { await model.decline(suggestion.id) } }
                    .buttonStyle(.quiet)
                    .disabled(model.isSaving)
            }
        }
        .padding(.vertical, 10)
    }

    private func row(_ routine: JSONValue, _ view: GateRoutines) -> some View {
        let id = RoutineSaving.id(of: routine)
        let isOn = routine["on"]?.bool == true
        let name = ApprovalText.line(routine["name"]?.string ?? "Routine")
        return VStack(alignment: .leading, spacing: 8) {
            words(routine)
            Text(verbatim: standing(id: id, isOn: isOn, view: view)).modifier(Aside())
            if deleting == id {
                Text("Delete this routine? What it already proposed lapses.").foregroundStyle(Palette.ink)
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    Button("Delete", role: .destructive) {
                        deleting = nil
                        Task { await model.delete(id) }
                    }
                    .buttonStyle(.outline)
                    Button("Cancel") { deleting = nil }.buttonStyle(.quiet)
                }
            } else {
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    Button(isOn ? "Pause" : "Turn on") { Task { await model.turn(routine, on: !isOn) } }
                        .buttonStyle(.outline)
                        .disabled(!view.verified || model.isSaving)
                        .accessibilityLabel("\(isOn ? "Pause" : "Turn on"): \(name)")
                    Button("Delete\u{2026}") { deleting = id }
                        .buttonStyle(.quiet)
                        .disabled(!view.verified || model.isSaving)
                        .accessibilityLabel("Delete: \(name)")
                }
            }
        }
        .padding(.vertical, 10)
    }

    /// What waits, or how it is, and when it runs next or why it last did not.
    private func standing(id: String, isOn: Bool, view: GateRoutines) -> String {
        let waiting = view.waiting(for: id)
        if waiting > 0 { return waiting == 1 ? "1 waits for you" : "\(waiting) wait for you" }
        if !isOn { return "Paused" }
        let core = model.core.value
        let held = core?.routines.first { $0.id == id }
        if held?.ended != nil { return "Ended" }
        let why = held?.history.last?.steps.first { $0.outcome == "not_run" }?.why
        let problem = why.flatMap { RoutineWords.why[$0] }.map { "Last time it did not run: \($0)" }
        let next = held?.next.flatMap { RoutineWords.moment($0, timeZone: core?.timezone ?? "") }
            .map { "Runs next \($0)" }
        let said = [next, problem].compactMap { $0 }
        return said.isEmpty ? "On" : said.joined(separator: ". ")
    }
}
