import SwiftUI

/// The three weights of button: the one thing to do, the other choice, and a quiet one.
struct EidoButtonStyle: ButtonStyle {
    enum Weight: CaseIterable {
        case primary, outline, quiet

        /// The words and the fill of a button that is off are greys of their own, not the ones that are
        /// on made faint: faint words fall under 4.5 to 1 (PaletteTests holds these).
        func words(isOn: Bool) -> Color {
            if !isOn { return Palette.muted }
            return self == .primary ? Palette.background : Palette.ink
        }

        func fill(isOn: Bool) -> Color {
            switch self {
            case .primary: isOn ? Palette.ink : Palette.well
            case .outline: isOn ? Palette.control : Palette.well
            case .quiet: .clear
            }
        }
    }

    let weight: Weight
    /// Fills the width it is given, as the buttons at the foot of an approval do.
    var wide = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            // A quiet one has no shape to centre its words in: they start where the words above do.
            .multilineTextAlignment(weight == .quiet && !wide ? .leading : .center)
            .foregroundStyle(weight.words(isOn: isEnabled))
            .padding(.horizontal, weight == .quiet ? 10 : 16)
            .padding(.vertical, 10)
            .frame(maxWidth: wide ? .infinity : nil, minHeight: 44)
            .background(weight.fill(isOn: isEnabled), in: RoundedRectangle(cornerRadius: 12))
            .overlay {
                if weight == .outline, isEnabled {
                    RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 12))
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// A row, a chip or any other shape that is itself the button: it dims under the finger, so a tap
/// is seen at once even when what it opens takes a moment.
struct PressStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(isEnabled ? (configuration.isPressed ? 0.55 : 1) : 0.4)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

extension View {
    /// A navigation bar that nothing shows through: text behind it runs under the title. Every page
    /// with a title has it (BarTests). A form or a list passes the ground it stands on.
    func solidBar(_ ground: Color = Palette.background) -> some View {
        toolbarBackground(ground, for: .navigationBar)
            .toolbarBackgroundVisibility(.visible, for: .navigationBar)
    }
}

extension View {
    /// For the label of a fold. The system centres a label that wraps, whatever is set around the fold,
    /// so the label says this itself (BarTests).
    func leadingLines() -> some View { multilineTextAlignment(.leading) }
}

extension ButtonStyle where Self == PressStyle {
    static var press: PressStyle { PressStyle() }
}

extension ButtonStyle where Self == EidoButtonStyle {
    static var primary: EidoButtonStyle { EidoButtonStyle(weight: .primary) }
    static var primaryWide: EidoButtonStyle { EidoButtonStyle(weight: .primary, wide: true) }
    static var outline: EidoButtonStyle { EidoButtonStyle(weight: .outline) }
    static var outlineWide: EidoButtonStyle { EidoButtonStyle(weight: .outline, wide: true) }
    static var quiet: EidoButtonStyle { EidoButtonStyle(weight: .quiet) }
}

/// A small rounded button in the strip above the composer. It is lower than the area that takes the
/// tap, and has an outline only where the owner asked for more contrast.
struct Chip: View {
    let title: String
    let symbol: String
    /// How many wait for the owner.
    var count = 0
    let action: () -> Void
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: symbol).foregroundStyle(Palette.muted)
                Text(title).foregroundStyle(Palette.secondary)
                if count > 0 { WaitingCount(count: count) }
            }
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .frame(minHeight: 34)
            .background(Palette.well, in: Capsule())
            .overlay { if contrast == .increased { Capsule().strokeBorder(Palette.controlBorder) } }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityLabel(count > 0 ? "\(title), \(count) waiting" : title)
    }
}

/// A small mark at the end of a row, with what it means for VoiceOver.
struct RowBadge: Equatable, Sendable {
    let symbol: String
    let spoken: String
}

/// How many wait for the owner, in the waiting colour. What holds it says so in words.
struct WaitingCount: View {
    let count: Int

    var body: some View {
        Text("\(count)")
            .font(.footnote.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(Palette.background)
            .padding(.horizontal, 7)
            .padding(.vertical, 1)
            .background(Palette.waiting, in: Capsule())
    }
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
                Button(action: action) { words }.buttonStyle(.press)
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
                AddressText(title, keepsParts: true).font(.body).foregroundStyle(Palette.ink)
                if let detail, !detail.isEmpty {
                    AddressText(detail, keepsParts: true).font(.subheadline).foregroundStyle(detailColor)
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
        // Keeps large text off the line between two rows.
        .padding(.vertical, 4)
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

/// A line that says something went wrong, with the one thing to do right under it. The broken ring
/// carries the red and the words stay plain to read, but for a warning about safety.
struct ProblemNote: View {
    let text: String
    /// What to look at first, in a few words.
    var detail: String?
    /// Something may not be safe, so the words are red too.
    var isWarning = false
    var action: (title: String, run: () -> Void)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: .stopped)
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(text).foregroundStyle(isWarning ? Palette.stopped : Palette.ink)
                    if let detail { Text(detail).font(.subheadline).foregroundStyle(Palette.muted) }
                }
                .accessibilityElement(children: .combine)
                if let action { Button(action.title, action: action.run).buttonStyle(.outline) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
