import SwiftUI

/// "What eido remembers": the list, with adding, changing and deleting.
struct MemoriesCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: MemoriesModel
    @State private var added = ""
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var editing: Memory.ID?
    @State private var edited = ""

    init(session: Session, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: MemoriesModel(session: session))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            add
            if let failure = model.failure { ProblemNote(text: failure) }
            if !model.deleted.isEmpty { deleted }
            Loaded(loader: model.loader, rows: 3) { list in
                if list.memories.isEmpty {
                    Text("Nothing yet.").foregroundStyle(Palette.muted)
                } else {
                    rows(list.memories)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .reads(model.loader, in: session)
    }

    private var add: some View {
        RowOrStack(spacing: 8, stackSpacing: 8, spreads: true) {
            TextField(
                typeSize.isAccessibilitySize ? "Add something" : "Add something eido should know", text: $added,
                axis: .vertical)
                .lineLimit(1...4)
                .frame(minHeight: 44)
                .accessibilityLabel("Add something eido should know")
            Button("Save") {
                Task { if await model.add(added) { added = "" } }
            }
            .buttonStyle(.outline)
            .disabled(!fits(added) || model.isSaving)
        }
    }

    private var deleted: some View {
        ThingRows {
            ForEach(model.deleted) { memory in
                RowOrStack(spacing: 12, stackSpacing: 6, spreads: true) {
                    Text(verbatim: "Deleted: \(memory.text)").foregroundStyle(Palette.muted)
                    Button("Undo") { Task { await model.restore(memory) } }
                        .buttonStyle(.outline)
                        .accessibilityLabel("Undo delete: \(memory.text)")
                        .disabled(model.isSaving)
                }
                .padding(.vertical, 10)
            }
        }
    }

    private func rows(_ memories: [Memory]) -> some View {
        let shown = size == .full ? memories : Array(memories.prefix(3))
        return VStack(alignment: .leading, spacing: 4) {
            ThingRows {
                ForEach(shown) { memory in row(memory) }
            }
            if shown.count < memories.count {
                Text("There are \(memories.count - shown.count) more. Open this full size to see them.")
                    .modifier(Aside())
            }
        }
    }

    @ViewBuilder
    private func row(_ memory: Memory) -> some View {
        if editing == memory.id {
            VStack(alignment: .leading, spacing: 8) {
                TextField("What eido should know", text: $edited, axis: .vertical)
                    .lineLimit(1...6)
                    .frame(minHeight: 44)
                    .accessibilityLabel("Change: \(memory.text)")
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    Button("Save change") {
                        Task { if await model.change(memory, to: edited) { editing = nil } }
                    }
                    .buttonStyle(.outline)
                    .disabled(!fits(edited) || model.isSaving)
                    Button("Cancel") { editing = nil }.buttonStyle(.quiet)
                }
            }
            .padding(.vertical, 10)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: memory.text).foregroundStyle(Palette.ink)
                    Text(verbatim: memory.dateLine(now: Date())).font(.subheadline).foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
                RowOrStack(spacing: 8, stackSpacing: 8) {
                    Button("Edit") {
                        edited = memory.text
                        editing = memory.id
                    }
                    .buttonStyle(.quiet)
                    .accessibilityLabel("Edit: \(memory.text)")
                    Button("Delete") { Task { await model.delete(memory) } }
                        .buttonStyle(.quiet)
                        .disabled(model.isSaving)
                        .accessibilityLabel("Delete: \(memory.text)")
                    if memory.suggestsRule {
                        Button("Make it a rule") { session.chat.show(ThingRef(.access)) }
                            .buttonStyle(.quiet)
                    }
                }
            }
            .padding(.vertical, 10)
        }
    }

    private func fits(_ text: String) -> Bool {
        let kept = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The Mac counts as JavaScript does.
        return !kept.isEmpty && kept.utf16.count <= MemoriesModel.maxLength
    }
}
