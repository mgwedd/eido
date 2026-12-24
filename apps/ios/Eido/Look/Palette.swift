import SwiftUI
import UIKit

/// The app's colours, light and dark. Neutrals carry everything that is so; orange means it waits
/// for the owner and red means it stopped. No other colour is used.
enum Palette {
    static let background = shade(light: 0xFFFFFF, dark: 0x09090B)
    static let card = shade(light: 0xFAFAFA, dark: 0x121215)
    static let well = shade(light: 0xECECEF, dark: 0x27272A)
    static let border = shade(light: 0xE4E4E7, dark: 0x27272A, strongLight: 0x71717A, strongDark: 0xA1A1AA)
    static let control = shade(light: 0xFFFFFF, dark: 0x18181B)
    static let controlBorder = shade(light: 0xD4D4D8, dark: 0x3F3F46, strongLight: 0x52525B, strongDark: 0xA1A1AA)
    static let ink = shade(light: 0x09090B, dark: 0xFAFAFA)
    static let secondary = shade(light: 0x3F3F46, dark: 0xD4D4D8)
    static let muted = shade(light: 0x63636B, dark: 0xA1A1AA, strongLight: 0x3F3F46, strongDark: 0xD4D4D8)
    /// The solid line: done, or working.
    static let line = shade(light: 0x85858D, dark: 0x71717A, strongLight: 0x3F3F46, strongDark: 0xD4D4D8)
    static let waiting = shade(light: 0xC2410C, dark: 0xFB923C)
    static let stopped = shade(light: 0xDC2626, dark: 0xF87171, strongLight: 0xB91C1C)

    /// `strong` colours replace the plain ones when the owner asked the system for more contrast.
    private static func shade(
        light: UInt32, dark: UInt32, strongLight: UInt32? = nil, strongDark: UInt32? = nil
    ) -> Color {
        Color(uiColor: UIColor { traits in
            let strong = traits.accessibilityContrast == .high
            let hex = traits.userInterfaceStyle == .dark
                ? (strong ? strongDark ?? dark : dark)
                : (strong ? strongLight ?? light : light)
            return UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        })
    }
}
