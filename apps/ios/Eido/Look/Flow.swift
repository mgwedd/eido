import SwiftUI

/// The one visual rule. A solid line is done or working, a dashed orange line waits for the owner,
/// and a broken red line has stopped.
enum FlowState: Equatable, Sendable {
    case done, waiting, stopped

    var color: Color {
        switch self {
        case .done: Palette.line
        case .waiting: Palette.waiting
        case .stopped: Palette.stopped
        }
    }

    /// The state in words, so it is never told by colour or shape alone.
    var spoken: String {
        switch self {
        case .done: "Done"
        case .waiting: "Waits for you"
        case .stopped: "Stopped"
        }
    }
}

/// A straight line through the middle of its frame.
struct StraightLine: Shape {
    let axis: Axis

    func path(in rect: CGRect) -> Path {
        Path { path in
            switch axis {
            case .vertical:
                path.move(to: CGPoint(x: rect.midX, y: rect.minY))
                path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
            case .horizontal:
                path.move(to: CGPoint(x: rect.minX, y: rect.midY))
                path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
            }
        }
    }
}

/// A line with a gap in its middle and a short cap across each cut end.
struct CutLine: Shape {
    let axis: Axis
    var gap: CGFloat = 18
    var cap: CGFloat = 5

    func path(in rect: CGRect) -> Path {
        let length = axis == .vertical ? rect.height : rect.width
        let half = min(gap, length) / 2
        return Path { path in
            for side in [CGFloat(-1), 1] {
                switch axis {
                case .vertical:
                    let end = side < 0 ? rect.minY : rect.maxY
                    let cut = rect.midY + side * half
                    path.move(to: CGPoint(x: rect.midX, y: end))
                    path.addLine(to: CGPoint(x: rect.midX, y: cut))
                    path.move(to: CGPoint(x: rect.midX - cap, y: cut))
                    path.addLine(to: CGPoint(x: rect.midX + cap, y: cut))
                case .horizontal:
                    let end = side < 0 ? rect.minX : rect.maxX
                    let cut = rect.midX + side * half
                    path.move(to: CGPoint(x: end, y: rect.midY))
                    path.addLine(to: CGPoint(x: cut, y: rect.midY))
                    path.move(to: CGPoint(x: cut, y: rect.midY - cap))
                    path.addLine(to: CGPoint(x: cut, y: rect.midY + cap))
                }
            }
        }
    }
}

extension StrokeStyle {
    static let flow = StrokeStyle(lineWidth: 2, lineCap: .round)
    static let flowWaiting = StrokeStyle(lineWidth: 2, lineCap: .round, dash: [2, 7])
}

/// One run of the line, along `axis`, filling the frame it is given.
struct FlowLine: View {
    let state: FlowState
    var axis: Axis = .vertical

    var body: some View {
        Group {
            switch state {
            case .done: StraightLine(axis: axis).stroke(state.color, style: .flow)
            case .waiting: StraightLine(axis: axis).stroke(state.color, style: .flowWaiting)
            case .stopped: CutLine(axis: axis).stroke(state.color, style: .flow)
            }
        }
        .frame(width: axis == .vertical ? 12 : nil, height: axis == .horizontal ? 12 : nil)
        .accessibilityHidden(true)
    }
}

/// The small mark at the start of a row: filled when done, a dashed ring while it waits, and a
/// broken ring when it stopped.
struct StateDot: View {
    let state: FlowState
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 13

    var body: some View {
        Group {
            switch state {
            case .done:
                Circle().fill(Palette.line).padding(1)
            case .waiting:
                Circle().strokeBorder(Palette.waiting, style: StrokeStyle(lineWidth: 2.5, dash: [3.2, 2.6]))
            case .stopped:
                ZStack {
                    Circle().trim(from: 0.08, to: 0.42).stroke(Palette.stopped, lineWidth: 2.5)
                    Circle().trim(from: 0.58, to: 0.92).stroke(Palette.stopped, lineWidth: 2.5)
                }
                .padding(1.25)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A round mark on the line with a symbol inside.
struct FlowNode: View {
    let symbol: String
    var state: FlowState = .done
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 32

    var body: some View {
        ZStack {
            Circle().fill(Palette.background)
            switch state {
            case .done:
                Circle().strokeBorder(Palette.line, lineWidth: 2)
            case .waiting:
                Circle().strokeBorder(
                    Palette.waiting, style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: [2, 5.2]))
            case .stopped:
                Circle().strokeBorder(Palette.stopped, lineWidth: 2)
            }
            Image(systemName: symbol)
                .font(.system(size: size * 0.44, weight: .medium))
                .foregroundStyle(state == .done ? Palette.secondary : state.color)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A row that hangs on the line: the line comes in from above, passes the mark and goes on below.
/// Rows stacked with no spacing between them join into one line at any text size.
struct FlowRow<Mark: View, Content: View>: View {
    let above: FlowState?
    let below: FlowState?
    var spacing: CGFloat = 14
    @ViewBuilder let mark: Mark
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .body) private var rail: CGFloat = 32

    var body: some View {
        HStack(alignment: .top, spacing: spacing) {
            VStack(spacing: 2) {
                segment(above).frame(height: 8)
                mark
                segment(below).frame(maxHeight: .infinity)
            }
            .frame(width: rail)
            content
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 8)
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private func segment(_ state: FlowState?) -> some View {
        if let state { FlowLine(state: state) } else { Color.clear.frame(width: 12) }
    }
}
