import SwiftUI

struct UnlockView: View {
    let model: AppModel

    var body: some View {
        FootedPage(anchor: .center) {
            VStack(spacing: 16) {
                RingMark().padding(.bottom, 8)
                if let notice = model.lockNotice, let message = Self.message(notice) {
                    Text(message).foregroundStyle(Self.isProblem(notice) ? Palette.stopped : Palette.secondary)
                }
                // Which Mac could not be reached.
                if model.lockNotice == .offline, let origin = model.origin {
                    Text(verbatim: origin.string).font(.footnote).foregroundStyle(Palette.muted)
                }
                if model.isKeyRefused { Text(Self.keyRefused).foregroundStyle(Palette.ink) }
            }
            .multilineTextAlignment(.center)
        } foot: {
            SetupButton(title: "Unlock with \(Biometry.here.name)", isWorking: model.isBusy, model: model) {
                Task { await model.unlock() }
            }
            if model.isKeyRefused {
                Button("Set up this iPhone again", action: model.setUpAgain)
                    .buttonStyle(.outlineWide)
                    .disabled(model.isBusy)
            }
        }
        .onChange(of: model.lockNotice) { _, notice in
            if let said = Self.message(notice) { AccessibilityNotification.Announcement(said).post() }
        }
    }

    static let keyRefused =
        "Your Mac did not accept this iPhone's key. Update eido on your Mac first if you just updated this app. If that does not help, set this iPhone up again with a new code from your Mac. The new key replaces this one."

    static func message(_ notice: LockNotice?) -> String? {
        switch notice {
        case nil: nil
        case .waiting: "Waiting for your Mac to answer"
        case .sessionEnded: "Your session ended. Unlock to continue."
        case .cancelled: "\(Biometry.here.name) was cancelled. eido is still locked."
        case .biometryFailed: "\(Biometry.here.name) did not match. eido is still locked."
        case .offline: "Can't reach eido. Check that Tailscale is connected."
        case .failed: "Couldn't unlock. Try again."
        }
    }

    /// A session that ran out and a Face ID the owner turned away are nothing gone wrong.
    static func isProblem(_ notice: LockNotice) -> Bool {
        switch notice {
        case .waiting, .sessionEnded, .cancelled: false
        case .biometryFailed, .offline, .failed: true
        }
    }
}
