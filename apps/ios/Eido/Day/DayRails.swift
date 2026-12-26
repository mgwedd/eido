import SwiftUI

/// Where the day's line and its tracks run, from the leading edge of the rows.
enum DayGrid {
    static func x(_ track: Int) -> CGFloat { 16 + CGFloat(track) * 15 }

    /// Where the words begin when up to `tracks` things are at once.
    static func gutter(tracks: Int) -> CGFloat { max(46, x(tracks - 1) + 22) }

    /// The space above and below a row's words.
    static let padding: CGFloat = 9
}

/// A row on the day's line. What is drawn lies behind the words and is as tall as they are, so rows
/// with no space between them join into one line at any text size.
struct DayRow<Rail: View, Content: View>: View {
    let gutter: CGFloat
    @ViewBuilder let rail: Rail
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(.vertical, DayGrid.padding)
            .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .padding(.leading, gutter)
            .background(alignment: .topLeading) {
                rail
                    .frame(width: gutter, alignment: .leading)
                    .frame(maxHeight: .infinity)
                    .accessibilityHidden(true)
            }
    }
}

/// Straight lines down the first `count` tracks.
struct TrackLines: Shape {
    let count: Int

    func path(in rect: CGRect) -> Path {
        Path { path in
            for track in 0..<count {
                path.move(to: CGPoint(x: DayGrid.x(track), y: rect.minY))
                path.addLine(to: CGPoint(x: DayGrid.x(track), y: rect.maxY))
            }
        }
    }
}

/// The line splitting into its tracks, or the tracks joining again.
struct TrackFork: Shape {
    let count: Int
    let joins: Bool

    func path(in rect: CGRect) -> Path {
        let (one, many) = joins ? (rect.maxY, rect.minY) : (rect.minY, rect.maxY)
        return Path { path in
            path.move(to: CGPoint(x: DayGrid.x(0), y: rect.minY))
            path.addLine(to: CGPoint(x: DayGrid.x(0), y: rect.maxY))
            for track in 1..<max(count, 2) {
                path.move(to: CGPoint(x: DayGrid.x(0), y: one))
                path.addCurve(
                    to: CGPoint(x: DayGrid.x(track), y: many),
                    control1: CGPoint(x: DayGrid.x(0), y: rect.midY),
                    control2: CGPoint(x: DayGrid.x(track), y: rect.midY))
            }
        }
    }
}

/// The stretch of an event that crosses one row. In its own row it is never shorter than a mark
/// that can be seen.
struct TrackBar: Shape {
    let bar: DayLayout.Bar

    static let width: CGFloat = 10

    func path(in rect: CGRect) -> Path {
        let top = bar.begins ? rect.minY + 3 : rect.minY
        var bottom: CGFloat = bar.ends ? rect.minY + rect.height * CGFloat(bar.reach) - 2 : rect.maxY
        if bar.begins { bottom = max(bottom, min(top + 24, rect.maxY - 2)) }
        guard bottom > top else { return Path() }
        let radius = Self.width / 2
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: bar.begins ? radius : 0, bottomLeadingRadius: bar.ends ? radius : 0,
            bottomTrailingRadius: bar.ends ? radius : 0, topTrailingRadius: bar.begins ? radius : 0)
        return shape.path(in: CGRect(
            x: DayGrid.x(bar.track) - radius, y: top, width: Self.width, height: bottom - top))
    }
}

/// One event's row: the tracks that run through it and the bars that lie on them.
struct EventRail: View {
    let tracks: Int
    let bars: [DayLayout.Bar]
    let color: Color

    var body: some View {
        ZStack(alignment: .topLeading) {
            TrackLines(count: tracks).stroke(Palette.line, style: .flow)
            ForEach(bars, id: \.eventId) { bar in
                if bar.waits {
                    TrackBar(bar: bar).fill(Palette.card)
                    TrackBar(bar: bar).stroke(Palette.waiting, style: StrokeStyle(lineWidth: 1.5, dash: [3, 3]))
                } else {
                    TrackBar(bar: bar).fill(color)
                }
            }
        }
    }
}

/// Several short events drawn one under the other, with a bracket that holds them together.
struct RunRail: View {
    let events: [DayEvent]
    let color: Color

    var body: some View {
        ZStack(alignment: .topLeading) {
            TrackLines(count: 1).stroke(Palette.line, style: .flow)
            RunBeads(shares: DayLayout.beads(events)).fill(color)
            RunBracket().stroke(Palette.line, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
        }
    }
}

private struct RunBeads: Shape {
    let shares: [Double]

    func path(in rect: CGRect) -> Path {
        let space = rect.insetBy(dx: 0, dy: 4)
        return Path { path in
            var top = space.minY
            for share in shares {
                let height = space.height * CGFloat(share)
                path.addRoundedRect(
                    in: CGRect(x: DayGrid.x(0) - 5, y: top, width: 10, height: max(height - 3, 2)),
                    cornerSize: CGSize(width: 4, height: 4))
                top += height
            }
        }
    }
}

private struct RunBracket: Shape {
    func path(in rect: CGRect) -> Path {
        let left = DayGrid.x(0) + 10
        return Path { path in
            path.move(to: CGPoint(x: left, y: rect.minY + 5))
            path.addLine(to: CGPoint(x: left + 5, y: rect.minY + 5))
            path.addLine(to: CGPoint(x: left + 5, y: rect.maxY - 8))
            path.addLine(to: CGPoint(x: left, y: rect.maxY - 8))
        }
    }
}

/// A mark on the line, in the middle of its row. It grows with the text, as far as the rail has room.
struct MarkRail<Mark: View>: View {
    @ViewBuilder let mark: Mark
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1

    var body: some View {
        ZStack(alignment: .leading) {
            TrackLines(count: 1).stroke(Palette.line, style: .flow)
            mark.scaleEffect(min(scale, 1.8)).frame(width: DayGrid.x(0) * 2)
        }
    }
}

/// The line ending in a filled mark: nothing more hangs on it.
struct EndRail: View {
    var body: some View {
        ZStack(alignment: .leading) {
            LastLine().stroke(Palette.line, style: .flow)
            StateDot(state: .done).frame(width: DayGrid.x(0) * 2)
        }
    }
}

private struct LastLine: Shape {
    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: DayGrid.x(0), y: rect.minY))
            path.addLine(to: CGPoint(x: DayGrid.x(0), y: rect.midY))
        }
    }
}

/// Holds the place of the day's events on the line while they are read for the first time.
struct LoadingDay: View {
    let gutter: CGFloat
    let isSlow: Bool

    private static let widths: [CGFloat] = [150, 190, 120]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Self.widths, id: \.self) { width in
                row {
                    HStack(spacing: 10) {
                        PlaceholderBar(width: width)
                        Spacer(minLength: 0)
                        PlaceholderBar(width: 48)
                    }
                    .modifier(Breathing())
                }
            }
            if isSlow { row { SlowWords() } }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(LoadingNote.words(isSlow: isSlow))
    }

    private func row<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        DayRow(
            gutter: gutter, rail: { TrackLines(count: 1).stroke(Palette.line, style: .flow) }, content: content)
    }
}

/// Something due on a day: a diamond, filled once it is settled.
struct DueDiamond: View {
    var isSettled = false
    var color: Color = Palette.ink

    var body: some View {
        RoundedRectangle(cornerRadius: 2)
            .fill(isSettled ? Palette.line : Palette.card)
            .overlay {
                RoundedRectangle(cornerRadius: 2).strokeBorder(isSettled ? Palette.line : color, lineWidth: 2)
            }
            .frame(width: 11, height: 11)
            .rotationEffect(.degrees(45))
            .frame(width: 17, height: 17)
            .accessibilityHidden(true)
    }
}

/// A branch that leaves the line for a round mark at the start of the words: solid, dashed while it
/// waits, and cut when it stopped. The line itself goes on.
struct BranchRail: View {
    let state: FlowState
    @ScaledMetric(relativeTo: .body) private var node: CGFloat = 32

    var body: some View {
        ZStack(alignment: .topLeading) {
            TrackLines(count: 1).stroke(Palette.line, style: .flow)
            Branch(isCut: state == .stopped, y: DayGrid.padding + node / 2)
                .stroke(state.color, style: state == .waiting ? .flowWaiting : .flow)
        }
    }
}

private struct Branch: Shape {
    let isCut: Bool
    /// How far down the branch ends: the middle of the mark it leads to.
    let y: CGFloat

    func path(in rect: CGRect) -> Path {
        let from = CGPoint(x: DayGrid.x(0), y: rect.minY)
        let corner = CGPoint(x: DayGrid.x(0), y: y)
        return Path { path in
            path.move(to: from)
            guard isCut else {
                path.addQuadCurve(to: CGPoint(x: rect.maxX, y: y), control: corner)
                return
            }
            let ends = (x: DayGrid.x(0) + 11, next: DayGrid.x(0) + 21)
            path.addQuadCurve(to: CGPoint(x: ends.x, y: y), control: corner)
            for end in [ends.x, ends.next] {
                path.move(to: CGPoint(x: end, y: y - 6))
                path.addLine(to: CGPoint(x: end, y: y + 6))
            }
            path.move(to: CGPoint(x: ends.next, y: y))
            path.addLine(to: CGPoint(x: rect.maxX, y: y))
        }
    }
}
