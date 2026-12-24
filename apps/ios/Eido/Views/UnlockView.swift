import SwiftUI

struct UnlockView: View {
    let model: AppModel

    var body: some View {
        // In the middle while it fits, and it scrolls when large text needs more than the screen.
        GeometryReader { space in
            ScrollView {
                content.frame(maxWidth: .infinity, minHeight: space.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onChange(of: model.lockNotice) { _, notice in
            if let said = Self.message(notice) { AccessibilityNotification.Announcement(said).post() }
        }
    }

    private var content: some View {
        VStack(spacing: 24) {
            Text("Unlock Eido").font(.largeTitle.bold()).accessibilityAddTraits(.isHeader)
            if let origin = model.origin {
                LabeledContent("Origin", value: origin.string).font(.footnote)
            }
            if let message = Self.message(model.lockNotice) {
                Text(message)
                    .foregroundStyle(Palette.stopped)
                    .multilineTextAlignment(.center)
            }
            Button("Unlock with Face ID", systemImage: "faceid") { Task { await model.unlock() } }
                .buttonStyle(.primaryWide)
                .disabled(model.isBusy)
            if model.isKeyRefused {
                Text(Self.keyRefused).multilineTextAlignment(.center)
                Button("Set up this iPhone again", action: model.setUpAgain)
                    .buttonStyle(.outline)
                    .disabled(model.isBusy)
            }
        }
        .padding()
    }

    static let keyRefused =
        "Your Mac did not accept this iPhone's key. Update eido on your Mac first if you just updated this app. If that does not help, set this iPhone up again with a new code from your Mac. The new key replaces this one."

    static func message(_ notice: LockNotice?) -> String? {
        switch notice {
        case nil: nil
        case .sessionEnded: "Your session ended. Unlock to continue."
        case .cancelled: "Face ID was cancelled. Eido is still locked."
        case .biometryFailed: "Face ID did not match. Eido is still locked."
        case .offline: "Can't reach Eido. Check that Tailscale is connected."
        case .failed: "Couldn't unlock. Try again."
        }
    }
}
