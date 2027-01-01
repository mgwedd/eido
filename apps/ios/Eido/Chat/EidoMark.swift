import SwiftUI

/// eido's own mark, beside its name.
struct EidoMark: View {
    @ScaledMetric(relativeTo: .headline) private var size: CGFloat = 14

    var body: some View {
        Circle()
            .strokeBorder(Palette.ink, lineWidth: size * 0.21)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// The same ring with one part of it going round, while eido works. It stands still where less
/// motion was asked for.
struct WorkingMark: View {
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 16
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let turn: TimeInterval = 1.4

    var body: some View {
        let width = size * 0.17
        ZStack {
            Circle().strokeBorder(Palette.border, lineWidth: width)
            TimelineView(.animation(minimumInterval: nil, paused: reduceMotion)) { context in
                Circle()
                    .trim(from: 0, to: 0.3)
                    .stroke(Palette.line, style: StrokeStyle(lineWidth: width, lineCap: .round))
                    .padding(width / 2)
                    .rotationEffect(.degrees(reduceMotion ? -90 : Self.degrees(at: context.date)))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private static func degrees(at date: Date) -> Double {
        date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: turn) / turn * 360
    }
}

/// The wait for an answer in the chat, where its words will come.
struct WorkingNote: View {
    var body: some View {
        WorkingMark()
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Loading")
    }
}
