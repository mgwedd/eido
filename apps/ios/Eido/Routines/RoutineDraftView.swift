import SwiftUI

/// The routine an answer drafted from the owner's sentence. Nothing is saved until they turn it on.
struct RoutineDraftView: View {
    let entry: AskModel.Entry
    let draft: RoutineDraft
    let session: Session
    @State private var isSaving = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let routine = draft.routine {
                if let sentence = RoutineWords.sentence(routine) {
                    AddressText(sentence).foregroundStyle(Palette.ink)
                    if let missing = draft.missing {
                        Text(verbatim: missing).foregroundStyle(Palette.secondary)
                    } else if entry.routineIsOn {
                        Text("It is on.").foregroundStyle(Palette.secondary)
                        Button("Open Routines") { session.chat.show(ThingRef(.routines)) }.buttonStyle(.outline)
                    } else {
                        Button(isSaving ? "Turning on\u{2026}" : "Turn on") { Task { await turnOn(routine) } }
                            .buttonStyle(.primary)
                            .disabled(isSaving)
                    }
                } else {
                    Text("This app can\u{2019}t show this routine. Update eido on this iPhone.")
                        .foregroundStyle(Palette.secondary)
                }
            } else {
                Text("Say what to do, and when to do it again.").foregroundStyle(Palette.secondary)
            }
            if let failure { ProblemNote(text: failure) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Added to the list as it is in force now. The same routine again takes its own place, so a
    /// second try adds nothing.
    private func turnOn(_ routine: JSONValue) async {
        isSaving = true
        failure = nil
        defer { isSaving = false }
        do {
            let view: GateRoutines = try await session.gate.api.get(RoutineSaving.gatePath)
            guard view.verified else {
                failure = "Your Mac couldn\u{2019}t check your routines, so nothing was saved."
                return
            }
            let next = RoutineSaving.placing(
                RoutineSaving.switched(routine, on: true), in: view.routines.map(\.routine))
            _ = try await RoutineSaving.save(next, replaces: view.hash, api: session.gate.api)
            session.ask.routineTurnedOn(entry.id)
            session.changed()
        } catch {
            if LoadProblem(error) == .refused { _ = await session.refused() }
            failure = RoutinesModel.words(for: error)
        }
    }
}
