import SwiftUI

struct RootView: View {
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch model.phase {
            case .launching:
                ProgressView().controlSize(.large).frame(maxWidth: .infinity, maxHeight: .infinity)
            case .enrolment:
                EnrolmentView(model: model)
            case .recoveryKey(let key):
                RecoveryKeyView(recoveryKey: key, onSaved: model.recoveryKeySaved)
            case .locked:
                UnlockView(model: model)
            case .ready:
                if let session = model.session { ChatView(session: session) }
            }
        }
        .tint(Palette.ink)
        .background(PrivacyCover(isUp: isCovered))
    }

    /// The app switcher keeps a picture of the screen, so an open session and a recovery key are
    /// covered while the app is not in front. Face ID also makes the app inactive: what is being
    /// approved stays in view then.
    private var isCovered: Bool {
        switch model.phase {
        case .ready, .recoveryKey: break
        case .launching, .enrolment, .locked: return false
        }
        switch scenePhase {
        case .active: return false
        case .inactive: return model.session?.signer.isSigning != true
        default: return true
        }
    }
}
