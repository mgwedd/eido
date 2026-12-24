import SwiftUI

/// What a connection could do before, what is new, and what is gone, each on eido's line. The new
/// part is dashed until it is allowed. What is listed is what Face ID signs.
struct ConnectionReviewView: View {
    let review: ConnectionReview
    let isAllowing: Bool
    let keep: () -> Void
    let allow: () -> Void

    private var name: String { KnownConnector.of(review.connector).name }

    /// One row on the line, with the line above and below it.
    private struct Row: Identifiable {
        enum Kind: Equatable { case kept, new, gone, place }
        let kind: Kind
        let line: ChangeLine
        var id: String { "\(kind) \(line.id)" }

        var state: FlowState {
            switch kind {
            case .kept: .done
            case .new, .place: .waiting
            case .gone: .stopped
            }
        }
    }

    private var rows: [Row] {
        review.kept.map { Row(kind: .kept, line: $0) } + review.new.map { Row(kind: .new, line: $0) }
            + review.gone.map { Row(kind: .gone, line: $0) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: heading)
                .font(.headline)
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if review.new.isEmpty && review.gone.isEmpty {
                Text("What it can do is the same. An address or a limit it uses changed.").foregroundStyle(Palette.secondary)
            }
            list(rows)
            if !review.places.isEmpty {
                Text("Where it can go and what it signs in for, once you allow this")
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                list(review.places.map { Row(kind: .place, line: $0) })
            }
            buttons
        }
    }

    private func list(_ rows: [Row]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                flow(row, above: index == 0 ? nil : rows[index - 1].state, isLast: index == rows.count - 1)
            }
        }
    }

    private var heading: String {
        if !review.new.isEmpty { return "\(name) can do something new" }
        return review.gone.isEmpty ? "\(name) was updated" : "\(name) can do less"
    }

    private func flow(_ row: Row, above: FlowState?, isLast: Bool) -> some View {
        FlowRow(above: above == nil ? nil : row.state, below: isLast ? nil : row.state) {
            StateDot(state: row.state)
        } content: {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.line.title)
                    .foregroundStyle(row.kind == .kept || row.kind == .place ? Palette.ink : row.state.color)
                if let note = Self.note(row) {
                    Text(verbatim: note).font(.subheadline).foregroundStyle(Palette.secondary)
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    /// "New. Changes things, asks you first".
    private static func note(_ row: Row) -> String? {
        let mark = switch row.kind {
        case .kept, .place: ""
        case .new: "New"
        case .gone: "No longer"
        }
        let words = [mark, row.line.detail ?? ""].filter { !$0.isEmpty }
        return words.isEmpty ? nil : words.joined(separator: ". ")
    }

    private var buttons: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                keepButton(.outline)
                allowButton
            }
            VStack(spacing: 10) {
                allowButton
                keepButton(.outlineWide)
            }
        }
        .disabled(isAllowing)
    }

    private func keepButton(_ style: EidoButtonStyle) -> some View {
        Button(review.isPaused ? "Keep paused" : "Keep it as it is", action: keep).buttonStyle(style)
    }

    private var allowButton: some View {
        Button(action: allow) {
            if isAllowing { ProgressView() } else { Label("Allow the change", systemImage: "faceid") }
        }
        .buttonStyle(.primaryWide)
        .accessibilityLabel("Allow the change with Face ID")
    }
}
