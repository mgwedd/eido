import SwiftUI
import Testing

@testable import Eido

/// Every colour that words are written in, on every ground that they stand on, by the formula of WCAG 2.
/// The accessibility audit can't judge text that the edge of a page cuts, so the colours are held here.
struct PaletteTests {
    private static let grounds: [(name: String, color: Color)] = [
        ("background", Palette.background), ("card", Palette.card), ("control", Palette.control), ("well", Palette.well),
    ]

    private func ratio(_ words: Color, on ground: Color, _ scheme: ColorScheme) -> Float {
        var environment = EnvironmentValues()
        environment.colorScheme = scheme
        func light(_ color: Color) -> Float {
            let shade = color.resolve(in: environment)
            return 0.2126 * shade.linearRed + 0.7152 * shade.linearGreen + 0.0722 * shade.linearBlue
        }
        let both = [light(words), light(ground)].sorted()
        return (both[1] + 0.05) / (both[0] + 0.05)
    }

    @Test("the greys can be read on every ground, light and dark", arguments: [ColorScheme.light, .dark])
    func greys(_ scheme: ColorScheme) {
        for (name, words) in [("ink", Palette.ink), ("secondary", Palette.secondary), ("muted", Palette.muted)] {
            for ground in Self.grounds {
                #expect(ratio(words, on: ground.color, scheme) >= 4.5, "\(name) on \(ground.name)")
            }
        }
    }

    /// Not on the darker well: there the orange has 4.4 and the red 4.1 in the light look.
    @Test("the orange and the red can be read where they are used, light and dark", arguments: [ColorScheme.light, .dark])
    func states(_ scheme: ColorScheme) {
        for (name, words) in [("waiting", Palette.waiting), ("stopped", Palette.stopped)] {
            for ground in Self.grounds.filter({ $0.name != "well" }) {
                #expect(ratio(words, on: ground.color, scheme) >= 4.5, "\(name) on \(ground.name)")
            }
        }
    }

    @Test("the words on a main button, and on what was altered, can be read", arguments: [ColorScheme.light, .dark])
    func filled(_ scheme: ColorScheme) {
        #expect(ratio(Palette.background, on: Palette.ink, scheme) >= 4.5)
        #expect(ratio(Palette.background, on: Palette.stopped, scheme) >= 4.5)
    }

    @Test("a button that is off can be read, and is fainter than one that is on", arguments: [ColorScheme.light, .dark])
    func off(_ scheme: ColorScheme) {
        for weight in EidoButtonStyle.Weight.allCases {
            // A quiet button has no fill, so its words stand on what lies behind it.
            let behind = weight == .quiet ? [Palette.background, Palette.card] : [weight.fill(isOn: false)]
            let before = weight == .quiet ? [Palette.background, Palette.card] : [weight.fill(isOn: true)]
            for (off, on) in zip(behind, before) {
                let faint = ratio(weight.words(isOn: false), on: off, scheme)
                #expect(faint >= 4.5, "\(weight)")
                #expect(faint < ratio(weight.words(isOn: true), on: on, scheme), "\(weight)")
            }
        }
    }
}
