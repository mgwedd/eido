import SwiftUI

/// The first screen of a new iPhone: what eido is, and the two ways to go on.
struct WelcomeView: View {
    let model: AppModel
    let go: (EnrolmentView.Step) -> Void

    var body: some View {
        FootedPage(anchor: .center) {
            VStack(spacing: 12) {
                RingMark().padding(.bottom, 8)
                Text(verbatim: "eido")
                    .font(.largeTitle.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("A private assistant that runs on your own Mac. Ask, see your day and approve with \(Biometry.here.name) from here.")
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: 340)
            }
            .multilineTextAlignment(.center)
        } foot: {
            Button("Set up with your Mac") { go(.setup) }.buttonStyle(.primaryWide)
            Button("Try the demo", action: model.openDemo).buttonStyle(.outlineWide).disabled(model.isBusy)
            Button("Lost your devices? Recover") { go(.recovery) }.buttonStyle(.quiet)
            HelpLinks()
        }
        .solidBar()
    }
}
