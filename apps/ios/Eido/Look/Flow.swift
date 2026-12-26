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

// MARK: - From one state to another

extension EnvironmentValues {
    /// False where a new state just stands there: a change that still runs has not arrived.
    @Entry var flowIsDrawn: Bool = true
    /// How long a part of the line waits for the part before it, in seconds.
    @Entry var flowDelay: Double = 0
}

/// The new state is drawn over the old one from where the line starts, and the old one goes as it
/// is passed. A mark that comes on screen in its state is just there.
struct FlowPassing: Transition {
    var axis: Axis = .vertical

    func body(content: Content, phase: TransitionPhase) -> some View {
        content.clipShape(
            FlowStretch(axis: axis, from: phase == .didDisappear ? 1 : 0, to: phase == .willAppear ? 0 : 1))
    }
}

/// The part of a frame between two places along `axis`, with room for round ends around it.
struct FlowStretch: Shape {
    let axis: Axis
    var from: CGFloat
    var to: CGFloat

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(from, to) }
        set {
            from = newValue.first
            to = newValue.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let room = rect.insetBy(dx: -4, dy: -4)
        let part = max(0, to - from)
        return switch axis {
        case .vertical:
            Path(CGRect(x: room.minX, y: room.minY + room.height * from, width: room.width, height: room.height * part))
        case .horizontal:
            Path(CGRect(x: room.minX + room.width * from, y: room.minY, width: room.width * part, height: room.height))
        }
    }
}

/// Done travels along the line, part after part, about half a second in all. Any other state comes
/// to all parts together, and quicker.
private struct FlowMotion: ViewModifier {
    let state: FlowState
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.flowIsDrawn) private var isDrawn
    @Environment(\.flowDelay) private var delay

    func body(content: Content) -> some View { content.animation(animation, value: state) }

    private var animation: Animation? {
        guard isDrawn, !reduceMotion else { return nil }
        return state == .done ? .easeInOut(duration: 0.3).delay(delay) : Motion.settle(reduceMotion)
    }
}

private extension View {
    func flows(to state: FlowState) -> some View { modifier(FlowMotion(state: state)) }
}

// MARK: - The line and its marks

/// One run of the line, along `axis`, filling the frame it is given.
struct FlowLine: View {
    let state: FlowState
    var axis: Axis = .vertical

    var body: some View {
        ZStack {
            switch state {
            case .done:
                StraightLine(axis: axis).stroke(state.color, style: .flow).transition(FlowPassing(axis: axis))
            case .waiting:
                StraightLine(axis: axis).stroke(state.color, style: .flowWaiting).transition(FlowPassing(axis: axis))
            case .stopped:
                CutLine(axis: axis).stroke(state.color, style: .flow).transition(FlowPassing(axis: axis))
            }
        }
        .flows(to: state)
        .frame(width: axis == .vertical ? 12 : nil, height: axis == .horizontal ? 12 : nil)
        .accessibilityHidden(true)
    }
}

/// The small mark at the start of a row: filled when done, a dashed ring while it waits, and a
/// broken ring when it stopped.
struct StateDot: View {
    let state: FlowState
    /// On its way and not there yet: a whole ring that is not filled.
    var isOpen = false
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 13

    var body: some View {
        ZStack {
            switch state {
            case .done where isOpen:
                Circle().strokeBorder(Palette.line, lineWidth: 2).padding(1).transition(FlowPassing())
            case .done:
                Circle().fill(Palette.line).padding(1).transition(FlowPassing())
            case .waiting:
                Circle().strokeBorder(Palette.waiting, style: StrokeStyle(lineWidth: 2.5, dash: [3.2, 2.6]))
                    .transition(FlowPassing())
            case .stopped:
                ZStack {
                    Circle().trim(from: 0.08, to: 0.42).stroke(Palette.stopped, lineWidth: 2.5)
                    Circle().trim(from: 0.58, to: 0.92).stroke(Palette.stopped, lineWidth: 2.5)
                }
                .padding(1.25)
                .transition(FlowPassing())
            }
        }
        .flows(to: state)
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
                Circle().strokeBorder(Palette.line, lineWidth: 2).transition(FlowPassing())
            case .waiting:
                Circle().strokeBorder(
                    Palette.waiting, style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: [2, 5.2]))
                    .transition(FlowPassing())
            case .stopped:
                Circle().strokeBorder(Palette.stopped, lineWidth: 2).transition(FlowPassing())
            }
            Image(systemName: symbol)
                .font(.system(size: size * 0.44, weight: .medium))
                .foregroundStyle(state == .done ? Palette.secondary : state.color)
        }
        .flows(to: state)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A row that hangs on the line: the line comes in from above, passes the mark and goes on below.
/// Rows stacked with no spacing between them join into one line at any text size. When the line comes
/// to be done, a row it starts from goes first and the rows it leads to follow.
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
                segment(above).frame(height: 8).environment(\.flowDelay, 0.15)
                mark.environment(\.flowDelay, above == nil ? 0 : 0.2)
                segment(below).frame(maxHeight: .infinity).environment(\.flowDelay, above == nil ? 0 : 0.2)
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

/// Words at the end of a short line: how something ended, or that nothing is left to do.
struct FlowEnd<Words: View>: View {
    let state: FlowState
    /// The line has set out and not arrived, so its mark is not filled.
    var isOpen = false
    @ViewBuilder let words: Words
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        layout {
            HStack(spacing: 2) {
                FlowLine(state: state, axis: .horizontal).frame(width: 36)
                StateDot(state: state, isOpen: isOpen).environment(\.flowDelay, 0.2)
            }
            words.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
