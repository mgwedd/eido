import SwiftUI

/// Every feature in one list, found by typing or by looking. What is not a feature becomes a question.
struct EverythingView: View {
    let session: Session
    @State private var query = ""
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// What the return key does with what was typed.
    enum Return: Equatable { case open(Thing.ID), ask }

    /// Opens the one thing that is left and asks when nothing is. With more left, the owner picks one.
    static func onReturn(_ query: String) -> Return? {
        guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let found = Thing.search(query)
        guard let only = found.first else { return .ask }
        return found.count == 1 ? .open(only.kind) : nil
    }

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
                    Button("Ask eido “\(query)”", systemImage: "bubble.left", action: ask)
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
            .onSubmit(of: .search, submit)
            .navigationTitle("Everything")
            .navigationBarTitleDisplayMode(.inline)
            .solidBar(Color(uiColor: .systemGroupedBackground))
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Close", systemImage: "xmark") { dismiss() } }
            }
        }
        .presentationDragIndicator(.visible)
    }

    private func submit() {
        switch Self.onReturn(query) {
        case .open(let kind)?: if let thing = Thing.of(kind) { open(thing) }
        case .ask?: ask()
        case nil: break
        }
    }

    private func open(_ thing: Thing) { session.chat.open(ThingRef(thing.kind), asked: thing.title) }

    private func ask() {
        session.ask.put(query)
        dismiss()
        session.chat.send()
    }

    private func row(_ thing: Thing) -> some View {
        Button { open(thing) } label: {
            HStack {
                Label {
                    Text(thing.title)
                } icon: {
                    Image(systemName: thing.symbol).foregroundStyle(Palette.muted)
                }
                Spacer()
                if thing.kind == .waiting, session.waiting.count > 0 { WaitingCount(count: session.waiting.count) }
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(
            thing.kind == .waiting && session.waiting.count > 0
                ? "\(thing.title), \(session.waiting.count) waiting" : thing.title)
    }
}
