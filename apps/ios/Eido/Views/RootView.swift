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
        .background(PrivacyCover(
            isUp: awaitsGate || Self.isCovered(
                model.phase, scene: scenePhase, isSigning: model.session?.signer.isSigning == true),
            isWaiting: awaitsGate && scenePhase == .active))
    }

    /// Back from the background, and the gate has not said yet that the session still runs.
    private var awaitsGate: Bool { model.session?.awaitsGate == true }

    /// The app switcher keeps a picture of the screen, so an open session, a recovery key and the codes
    /// typed at setup are covered while the app is not in front. Face ID and a question for permission
    /// also make the app inactive: what is being approved, the lock screen and the form at setup stay in view then.
    static func isCovered(_ phase: Phase, scene: ScenePhase, isSigning: Bool) -> Bool {
        switch phase {
        case .launching: return false
        case .locked, .enrolment: return scene == .background
        case .ready, .recoveryKey: break
        }
        switch scene {
        case .active: return false
        case .inactive: return !isSigning
        default: return true
        }
    }
}
