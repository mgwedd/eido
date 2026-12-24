import SwiftUI

struct UnlockView: View {
    let model: AppModel

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Text("Unlock Eido").font(.largeTitle.bold())
            if let origin = model.origin {
                LabeledContent("Origin", value: origin.string)
                    .font(.footnote)
                    .padding(.horizontal)
            }
            if let message = Self.message(model.lockNotice) {
                Text(message)
                    .foregroundStyle(Palette.stopped)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal)
            }
            Button {
                Task { await model.unlock() }
            } label: {
                Label("Unlock with Face ID", systemImage: "faceid")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(model.isBusy)
            .padding(.horizontal)
            Spacer()
        }
    }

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
