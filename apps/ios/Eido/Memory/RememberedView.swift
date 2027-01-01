import SwiftUI

/// What an answer saved, with the way to take each back right there.
struct RememberedView: View {
    let entry: AskModel.Entry
    let items: [AskRemembered]
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(items, id: \.id) { item in line(item) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .settles(on: entry.undos)
    }

    @ViewBuilder
    private func line(_ item: AskRemembered) -> some View {
        let undo = entry.undos[item.id]
        if undo == .undone {
            Text("Undone").font(.subheadline).foregroundStyle(Palette.muted)
        } else {
            VStack(alignment: .leading, spacing: 4) {
                RowOrStack(spacing: 12, stackSpacing: 4, spreads: true) {
                    Text(verbatim: "\(item.before == nil ? "Remembered" : "Changed"): \(item.text)")
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                    Button(undo == .undoing ? "Undoing\u{2026}" : "Undo") {
                        Task { await session.ask.takeBack(entry.id, item) }
                    }
                    .buttonStyle(.quiet)
                    .disabled(undo == .undoing)
                    .accessibilityLabel("Undo: \(item.text)")
                }
                if undo == .failed {
                    ProblemNote(text: "Could not undo. Try again.")
                }
                if undo == .changed {
                    ProblemNote(
                        text: "You changed it since, so it stays as it is now.",
                        action: ("Open What eido remembers", { session.chat.show(ThingRef(.memories)) }))
                }
                if item.suggestsRule {
                    Button("Make it a rule") { session.chat.show(ThingRef(.access)) }.buttonStyle(.quiet)
                }
            }
        }
    }
}
