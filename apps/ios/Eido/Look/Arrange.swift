import SwiftUI

/// Side by side while all of it fits on one line, else one under the other. The parts stay the same
/// views either way, so VoiceOver keeps its place when the text size changes.
struct RowOrStack: Layout {
    /// The least space between two of them in a row.
    var spacing: CGFloat = 10
    var stackSpacing: CGFloat = 10
    var rowAlignment: VerticalAlignment = .center
    var stackAlignment: HorizontalAlignment = .leading
    /// In a row the last one goes to the far end.
    var spreads = false
    /// Under each other the last one comes first, where a row ends with its main button.
    var lastOnTop = false

    private struct Place {
        let index: Int
        let origin: CGPoint
        let proposal: ProposedViewSize
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arranged(proposal.width, subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let offered = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? bounds.width
        for place in arranged(offered, subviews).places {
            subviews[place.index].place(
                at: CGPoint(x: bounds.minX + place.origin.x, y: bounds.minY + place.origin.y),
                anchor: .topLeading, proposal: place.proposal)
        }
    }

    private func arranged(_ width: CGFloat?, _ subviews: Subviews) -> (size: CGSize, places: [Place]) {
        guard !subviews.isEmpty else { return (size: .zero, places: []) }
        let ideals = subviews.map { $0.sizeThatFits(.unspecified).width }
        let natural = ideals.reduce(0, +) + spacing * CGFloat(subviews.count - 1)
        // Half a point of slack, so that a width rounded on its way here still fits.
        if let width, natural > width + 0.5 { return stack(width, subviews) }
        return row(width ?? natural, subviews, ideals: ideals, natural: natural)
    }

    /// What is left of the width goes to the ones that fill what they are given.
    private func row(
        _ width: CGFloat, _ subviews: Subviews, ideals: [CGFloat], natural: CGFloat
    ) -> (size: CGSize, places: [Place]) {
        let fills = subviews.map {
            $0.sizeThatFits(ProposedViewSize(width: .infinity, height: nil)).width == .infinity
        }
        let filling = fills.filter { $0 }.count
        let extra = filling == 0 ? 0 : max(width - natural, 0) / CGFloat(filling)
        let proposals = ideals.indices.map {
            ProposedViewSize(width: ideals[$0] + (fills[$0] ? extra : 0), height: nil)
        }
        let sizes = subviews.indices.map { subviews[$0].dimensions(in: proposals[$0]) }
        let above = sizes.map { $0[rowAlignment] }.max() ?? 0
        let below = sizes.map { $0.height - $0[rowAlignment] }.max() ?? 0
        let isSpread = spreads && subviews.count > 1
        var places: [Place] = []
        var x: CGFloat = 0
        for index in subviews.indices {
            if isSpread, index == subviews.count - 1 { x = max(x, width - sizes[index].width) }
            places.append(Place(
                index: index, origin: CGPoint(x: x, y: above - sizes[index][rowAlignment]), proposal: proposals[index]))
            x += sizes[index].width + spacing
        }
        return (size: CGSize(width: isSpread || filling > 0 ? width : natural, height: above + below), places: places)
    }

    private func stack(_ width: CGFloat, _ subviews: Subviews) -> (size: CGSize, places: [Place]) {
        let proposal = ProposedViewSize(width: width, height: nil)
        let sizes = subviews.map { $0.dimensions(in: proposal) }
        let before = sizes.map { $0[stackAlignment] }.max() ?? 0
        let after = sizes.map { $0.width - $0[stackAlignment] }.max() ?? 0
        let order = lastOnTop ? Array(subviews.indices.reversed()) : Array(subviews.indices)
        var places: [Place] = []
        var y: CGFloat = 0
        for index in order {
            places.append(Place(
                index: index, origin: CGPoint(x: before - sizes[index][stackAlignment], y: y), proposal: proposal))
            y += sizes[index].height + stackSpacing
        }
        return (size: CGSize(width: before + after, height: y - stackSpacing), places: places)
    }
}

/// Words with what belongs to them: beside them while the words still fit on their lines, else under
/// them at the far end, so the words have the whole width.
struct WordsAndSide<Words: View, Side: View>: View {
    /// Under them whatever the width.
    var stacks = false
    @ViewBuilder let words: Words
    @ViewBuilder let side: Side

    var body: some View {
        let layout = stacks
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(RowOrStack(spacing: 12, stackSpacing: 0, stackAlignment: .trailing))
        layout {
            words
            side.padding(.vertical, 4)
        }
    }
}

/// A page that scrolls, above a foot that stays in reach. The foot takes at most half the height and
/// then scrolls by itself, so at the largest text sizes the page stays readable and no button is cut off.
struct ReadingPage<Page: View, Foot: View>: View {
    /// Another place starts from its top.
    let place: String
    @ViewBuilder let page: Page
    @ViewBuilder let foot: Foot

    var body: some View {
        PageOverFoot {
            ScrollView {
                page.padding(20).frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .id(place)
            ScrollView { foot }
                .scrollBounceBehavior(.basedOnSize)
                .scrollIndicatorsFlash(onAppear: true)
        }
    }
}

/// The first view over the second, which is as tall as what is in it up to half the height.
private struct PageOverFoot: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { return }
        let whole = subviews[1].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height
        let foot = min(whole, bounds.height / 2)
        subviews[0].place(
            at: bounds.origin, anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: bounds.height - foot))
        subviews[1].place(
            at: CGPoint(x: bounds.minX, y: bounds.maxY - foot), anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: foot))
    }
}
