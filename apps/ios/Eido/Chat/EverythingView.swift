import SwiftUI

/// Every feature in one list, found by typing or by looking. What is not a feature becomes a question.
struct EverythingView: View {
    let session: Session
    @State private var query = ""
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                let found = Thing.search(query)
                ForEach(ThingGroup.allCases, id: \.self) { group in
                    let things = found.filter { $0.group == group }
                    if !things.isEmpty {
                        Section(group.rawValue) { ForEach(things) { row($0) } }
                    }
                }
                if found.isEmpty {
                    Button {
                        session.ask.draft = query
                        dismiss()
                        session.chat.send()
                    } label: {
                        Label("Ask eido “\(query)”", systemImage: "bubble.left")
                    }
                }
                if query.isEmpty {
                    Section {
                        Button(session.isDemo ? "Leave the demo" : "Lock eido", systemImage: "lock") {
                            dismiss()
                            Task { await model.lockNow() }
                        }
                    }
                }
            }
            .foregroundStyle(Palette.ink)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find anything in eido")
            .navigationTitle("Everything")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Close", systemImage: "xmark") { dismiss() } }
            }
        }
    }

    private func row(_ thing: Thing) -> some View {
        Button { session.chat.open(ThingRef(thing.kind), asked: thing.title) } label: {
            HStack {
                Label(thing.title, systemImage: thing.symbol)
                Spacer()
                if thing.kind == .waiting, session.waiting.count > 0 {
                    Text("\(session.waiting.count)").foregroundStyle(Palette.waiting)
                }
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(
            thing.kind == .waiting && session.waiting.count > 0
                ? "\(thing.title), \(session.waiting.count) waiting" : thing.title)
    }
}
