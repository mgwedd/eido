import SwiftUI

/// eido and what it is connected to: the picture, then the connection that is selected with what is
/// wrong and the one step that fixes it, then what is not connected.
struct ConnectionsCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: ConnectionsModel

    init(session: Session, connector: String?, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: ConnectionsModel(session: session, connector: connector))
    }

    var body: some View {
        Group {
            switch size {
            case .card: content
            case .full: ScrollView { content.padding(20) }.pullsToRead { await model.loader.refresh() }
            }
        }
        .reads(model.loader, in: session)
        .thingTitle(model.loader.value?.map.title)
    }

    private var content: some View {
        Loaded(loader: model.loader, rows: 4) { snapshot in
            VStack(alignment: .leading, spacing: 18) {
                if snapshot.map.nodes.isEmpty {
                    Text("Choose what eido may read.").foregroundStyle(Palette.secondary)
                } else {
                    ConnectionPicture(nodes: snapshot.map.nodes, selected: selected(in: snapshot), choose: model.choose)
                }
                if model.unconnected(in: snapshot) == nil, let node = model.node(in: snapshot) {
                    Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
                    ConnectionDetail(model: model, snapshot: snapshot, node: node, session: session)
                    note(snapshot)
                }
                notConnected(snapshot)
            }
        }
    }

    private func selected(in snapshot: ConnectionsModel.Snapshot) -> ConnectionNode.ID? {
        model.unconnected(in: snapshot) == nil ? model.node(in: snapshot)?.id : nil
    }

    @ViewBuilder
    private func note(_ snapshot: ConnectionsModel.Snapshot) -> some View {
        if let notice = model.note(in: snapshot) {
            if notice.isProblem {
                ProblemNote(text: notice.text)
            } else {
                Text(verbatim: notice.text).foregroundStyle(Palette.secondary)
            }
        }
    }

    @ViewBuilder
    private func notConnected(_ snapshot: ConnectionsModel.Snapshot) -> some View {
        let chosen = model.unconnected(in: snapshot)
        if !snapshot.map.unconnected.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text("Not connected")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
                    .accessibilityAddTraits(.isHeader)
                ThingRows {
                    ForEach(snapshot.map.unconnected) { known in
                        VStack(alignment: .leading, spacing: 10) {
                            ThingRow(title: known.name, opens: known != chosen, action: { model.choose(known.id) }) {
                                Image(systemName: known.symbol).foregroundStyle(Palette.muted).accessibilityHidden(true)
                            }
                            if known == chosen { connect(known, snapshot) }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func connect(_ known: KnownConnector, _ snapshot: ConnectionsModel.Snapshot) -> some View {
        if let step = ConnectionStep.of(known.id, in: snapshot.settings, now: snapshot.now) {
            ConnectionStepView(id: known.id, step: step, model: model, isFirstTime: true, review: {})
        }
        note(snapshot).padding(.bottom, 10)
    }
}
