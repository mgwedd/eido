import SwiftUI
import Testing

@testable import Eido

@MainActor
struct ArrangeTests {
    /// Two blocks, 100 wide each, with 10 between them in a row and 6 in a stack.
    private func size(offered width: CGFloat, spreads: Bool = false) -> CGSize {
        let host = UIHostingController(rootView: RowOrStack(spacing: 10, stackSpacing: 6, spreads: spreads) {
            Color.black.frame(width: 100, height: 20)
            Color.black.frame(width: 100, height: 30)
        })
        return host.sizeThatFits(in: CGSize(width: width, height: 500))
    }

    @Test("two that fit stand side by side, and a point less puts one under the other")
    func rowThenStack() {
        #expect(size(offered: 210) == CGSize(width: 210, height: 30))
        #expect(size(offered: 209) == CGSize(width: 100, height: 56))
    }

    @Test("what belongs to some words goes under them as soon as it would make them wrap")
    func wordsAndSide() {
        func height(offered width: CGFloat) -> CGFloat {
            let host = UIHostingController(rootView: WordsAndSide {
                Color.black.frame(idealWidth: 200, maxWidth: .infinity).frame(height: 40)
            } side: {
                Color.black.frame(width: 100, height: 30)
            })
            return host.sizeThatFits(in: CGSize(width: width, height: 500)).height
        }
        #expect(height(offered: 312) == 40)
        #expect(height(offered: 311) == 78)
    }

    @Test("a row that spreads takes all of its width")
    func spreads() {
        #expect(size(offered: 300).width == 210)
        #expect(size(offered: 300, spreads: true).width == 300)
    }
}
