import SwiftUI

/// eido with a line to every connection. The marks are real buttons, and the lines find them
/// wherever the text puts them. At the largest text sizes only the marks are left, as a list.
struct ConnectionPicture: View {
    let nodes: [ConnectionNode]
    let selected: ConnectionNode.ID?
    let choose: (ConnectionNode.ID) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var hub: CGFloat = 48

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            if !typeSize.isAccessibilitySize {
                Text("eido")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.background)
                    // Never shrunk to fit: text that shrinks does not grow with the reader's text size.
                    .fixedSize()
                    .frame(width: hub, height: hub)
                    .background(Palette.ink, in: Circle())
                    .anchorPreference(key: MarkBounds.self, value: .bounds) { [MarkBounds.hub: $0] }
                    .accessibilityHidden(true)
                Color.clear.frame(width: 64, height: 1)
            }
            VStack(alignment: .leading, spacing: 4) {
                ForEach(nodes) { node in
                    ConnectionNodeRow(node: node, isSelected: node.id == selected) { choose(node.id) }
                }
            }
        }
        .backgroundPreferenceValue(MarkBounds.self) { marks in
            GeometryReader { proxy in
                lines(marks.mapValues { proxy[$0] })
            }
        }
    }

    @ViewBuilder
    private func lines(_ marks: [String: CGRect]) -> some View {
        if let hub = marks[MarkBounds.hub] {
            ZStack {
                // What waits or stopped is drawn last, over the plain lines.
                ForEach(nodes.reversed()) { node in
                    if let mark = marks[node.id] {
                        ConnectionLine(
                            from: CGPoint(x: hub.midX, y: hub.midY), to: CGPoint(x: mark.minX - 2, y: mark.midY),
                            state: node.state)
                    }
                }
            }
            .accessibilityHidden(true)
        }
    }
}

/// Where the marks ended up, by node.
private struct MarkBounds: PreferenceKey {
    static let hub = "eido"
    static var defaultValue: [String: Anchor<CGRect>] { [:] }
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { _, new in new }
    }
}

private struct ConnectionNodeRow: View {
    let node: ConnectionNode
    let isSelected: Bool
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        Button(action: action) {
            HStack(alignment: .center, spacing: 10) {
                if typeSize.isAccessibilitySize {
                    StateDot(state: node.state).padding(.leading, 8)
                } else {
                    FlowNode(symbol: node.symbol, state: node.state)
                        .anchorPreference(key: MarkBounds.self, value: .bounds) { [node.id: $0] }
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: node.name).font(.body.weight(.medium)).foregroundStyle(Palette.ink)
                    Text(verbatim: node.status)
                        .font(.footnote)
                        .foregroundStyle(node.state == .done ? Palette.muted : node.state.color)
                    ForEach(node.behind, id: \.name) { Behind(connector: $0) }
                }
                Spacer(minLength: 0)
            }
            .multilineTextAlignment(.leading)
            .padding(.vertical, 5)
            .padding(.trailing, 8)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .background {
                // Not a tinted fill: the orange and the red would be too faint to read on it.
                if isSelected {
                    RoundedRectangle(cornerRadius: 12)
                        .fill(Palette.control)
                        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 16)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(node.state.spokenForConnection), \(node.spoken)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// One of the connections that a shared cause holds up.
private struct Behind: View {
    let connector: Connector

    var body: some View {
        let known = KnownConnector.of(connector.name)
        HStack(spacing: 6) {
            Image(systemName: known.symbol).font(.caption)
            Text(verbatim: known.name).font(.subheadline)
        }
        .foregroundStyle(Palette.muted)
        .padding(.top, 4)
    }
}

/// The curve from eido to one mark, drawn by the one rule: solid, dashed or broken.
private struct ConnectionLine: View {
    let from: CGPoint
    let to: CGPoint
    let state: FlowState

    var body: some View {
        switch state {
        case .done: ConnectionCurve(from: from, to: to).stroke(state.color, style: .flow)
        case .waiting: ConnectionCurve(from: from, to: to).stroke(state.color, style: .flowWaiting)
        case .stopped: ConnectionCurve(from: from, to: to, isCut: true).stroke(state.color, style: .flow)
        }
    }
}

/// Leaves eido upwards or downwards and arrives at the mark from its left. A cut one has a gap in
/// its middle with a short cap across each end.
struct ConnectionCurve: Shape {
    let from: CGPoint
    let to: CGPoint
    var isCut = false

    func path(in rect: CGRect) -> Path {
        let gap: CGFloat = 16, cap: CGFloat = 5
        let bend = from.x + (to.x - from.x) * 0.35
        let whole = Path { path in
            path.move(to: from)
            path.addCurve(to: to, control1: CGPoint(x: bend, y: from.y), control2: CGPoint(x: bend, y: to.y))
        }
        guard isCut else { return whole }
        let length = max(hypot(to.x - from.x, to.y - from.y), 1)
        // The cut sits past the middle, where the curve has left the others.
        let half = min(gap / length / 2, 0.2), middle: CGFloat = 0.6
        var cut = whole.trimmedPath(from: 0, to: middle - half)
        cut.addPath(whole.trimmedPath(from: middle + half, to: 1))
        for (inside, end) in [(middle - half - 0.02, middle - half), (middle + half + 0.02, middle + half)] {
            guard let near = whole.trimmedPath(from: 0, to: inside).currentPoint,
                  let edge = whole.trimmedPath(from: 0, to: end).currentPoint else { continue }
            let run = max(hypot(edge.x - near.x, edge.y - near.y), 0.001)
            let across = CGPoint(x: -(edge.y - near.y) / run * cap, y: (edge.x - near.x) / run * cap)
            cut.move(to: CGPoint(x: edge.x - across.x, y: edge.y - across.y))
            cut.addLine(to: CGPoint(x: edge.x + across.x, y: edge.y + across.y))
        }
        return cut
    }
}

extension FlowState {
    /// The state of a connection in words: the shared words are those of an approval.
    var spokenForConnection: String {
        switch self {
        case .done: "Connected"
        case .waiting: "Waits for you"
        case .stopped: "Stopped"
        }
    }
}
