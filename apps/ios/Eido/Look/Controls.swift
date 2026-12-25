import SwiftUI

/// The three weights of button: the one thing to do, the other choice, and a quiet one.
struct EidoButtonStyle: ButtonStyle {
    enum Weight { case primary, outline, quiet }

    let weight: Weight
    /// Fills the width it is given, as the buttons at the foot of an approval do.
    var wide = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .multilineTextAlignment(.center)
            .foregroundStyle(weight == .primary ? Palette.background : Palette.ink)
            .padding(.horizontal, weight == .quiet ? 10 : 16)
            .padding(.vertical, 10)
            .frame(maxWidth: wide ? .infinity : nil, minHeight: 44)
            .background(fill, in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                if weight == .outline {
                    RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12))
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.4)
    }

    private var fill: Color {
        switch weight {
        case .primary: Palette.ink
        case .outline: Palette.control
        case .quiet: .clear
        }
    }
}

extension ButtonStyle where Self == EidoButtonStyle {
    static var primary: EidoButtonStyle { EidoButtonStyle(weight: .primary) }
    static var primaryWide: EidoButtonStyle { EidoButtonStyle(weight: .primary, wide: true) }
    static var outline: EidoButtonStyle { EidoButtonStyle(weight: .outline) }
    static var outlineWide: EidoButtonStyle { EidoButtonStyle(weight: .outline, wide: true) }
    static var quiet: EidoButtonStyle { EidoButtonStyle(weight: .quiet) }
}

/// A small rounded button in the strip above the composer, and under a message.
struct Chip: View {
    let title: String
    var symbol: String?
    /// A number that waits for the owner, shown in the waiting colour.
    var count = 0
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).foregroundStyle(Palette.muted) }
                Text(title).foregroundStyle(Palette.ink)
                if count > 0 { Text("\(count)").fontWeight(.semibold).foregroundStyle(Palette.waiting) }
            }
            .font(.subheadline)
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(Palette.control, in: Capsule())
            .overlay { Capsule().strokeBorder(Palette.border) }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(count > 0 ? "\(title), \(count) waiting" : title)
    }
}

/// A small mark at the end of a row, with what it means for VoiceOver.
struct RowBadge: Equatable, Sendable {
    let symbol: String
    let spoken: String
}

/// One line of a list. The whole row is the target when it does something, and a chevron shows only
/// where something is left to do or read.
struct ThingRow<Leading: View, Trailing: View>: View {
    let title: String
    var detail: String?
    var detailColor: Color = Palette.muted
    var opens = false
    /// What VoiceOver says before the title, for a state shown only by the mark.
    var spokenState: String?
    var badge: RowBadge?
    var action: (() -> Void)?
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At the largest text sizes a control beside the words would leave them no room.
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        // With a control of its own on the right, only the words are the button.
        layout {
            if let action {
                Button(action: action) { words }.buttonStyle(.plain)
            } else {
                words
            }
            trailing
        }
        .frame(minHeight: 52)
    }

    private var words: some View {
        HStack(spacing: 12) {
            leading
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.body).foregroundStyle(Palette.ink)
                if let detail, !detail.isEmpty {
                    Text(detail).font(.subheadline).foregroundStyle(detailColor)
                }
            }
            .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            if let badge {
                Image(systemName: badge.symbol)
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
            }
            if opens {
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            [spokenState, title, detail, badge?.spoken].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(action == nil ? [] : .isButton)
    }
}

extension ThingRow where Trailing == EmptyView {
    init(
        title: String, detail: String? = nil, detailColor: Color = Palette.muted, opens: Bool = false,
        spokenState: String? = nil, badge: RowBadge? = nil, action: (() -> Void)? = nil,
        @ViewBuilder leading: () -> Leading
    ) {
        self.init(
            title: title, detail: detail, detailColor: detailColor, opens: opens, spokenState: spokenState,
            badge: badge, action: action, leading: leading, trailing: { EmptyView() })
    }
}

/// Rows with a thin line between them.
struct ThingRows<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Group(subviews: content) { rows in
                ForEach(rows) { row in
                    if row.id != rows.first?.id { Rectangle().fill(Palette.border).frame(height: 1) }
                    row
                }
            }
        }
    }
}

/// A line that says something went wrong, with the one thing to do about it.
struct ProblemNote: View {
    let text: String
    var action: (title: String, run: () -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                StateDot(state: .stopped)
                Text(text).foregroundStyle(Palette.stopped)
            }
            .accessibilityElement(children: .combine)
            if let action { Button(action.title, action: action.run).buttonStyle(.outline) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
