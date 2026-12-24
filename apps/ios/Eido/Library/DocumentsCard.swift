import SwiftUI

/// Everything eido keeps from mail, files and apps, found by typing.
struct DocumentsCard: View {
    let session: Session
    let entity: String?
    @State private var model: DocumentsModel

    init(session: Session, entity: String?) {
        self.session = session
        self.entity = entity
        _model = State(initialValue: DocumentsModel(core: session.core, entity: entity, onRefused: session.refused))
    }

    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: 14) {
            LibrarySearchField(prompt: "Search documents", text: $model.query)
            if model.searching != nil { WaitNote() }
            Loaded(loader: model.list.loader) { _ in rows }
            if model.entity != nil {
                Button("Show all documents") { model.showAll() }.buttonStyle(.quiet)
            }
        }
        .task(id: session.revision) { await model.list.refresh() }
        .thingTitle(title)
    }

    private var title: String? {
        guard model.entity != nil, let name = model.list.items.first?.entity.name else { return nil }
        return "Documents for \(name)"
    }

    @ViewBuilder
    private var rows: some View {
        let documents = model.list.items
        if documents.isEmpty {
            EmptyNote(text: model.isSearch ? "No document matches." : "No documents yet.")
        } else {
            ThingRows {
                ForEach(documents) { document in
                    ThingRow(
                        title: DocumentText.title(name: document.name, source: document.source),
                        detail: DocumentText.detail(of: document), opens: true,
                        action: { session.chat.show(ThingRef(.document, ["id": document.id])) }
                    ) {
                        Image(systemName: DocumentText.isMessage(document.mime) ? "envelope" : "doc.text")
                            .foregroundStyle(Palette.muted)
                    }
                }
            }
            MoreRows(list: model.list)
        }
    }
}
