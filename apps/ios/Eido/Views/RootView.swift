import SwiftUI

struct RootView: View {
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            Palette.background.ignoresSafeArea()
            switch model.phase {
            case .launching:
                LaunchView()
            case .enrolment:
                EnrolmentView(model: model).transition(.identity)
            case .recoveryKey(let key):
                RecoveryKeyView(recoveryKey: key, onSaved: model.recoveryKeySaved).transition(.identity)
            case .locked:
                UnlockView(model: model)
            case .ready:
                if let session = model.session {
                    // Fades in only. What it shows is gone the moment the session is.
                    ChatView(session: session).transition(.asymmetric(insertion: .opacity, removal: .identity))
                }
            }
        }
        // Nothing moves when a session ends, so nothing of it stays for the length of a fade.
        .animation(isOpen ? Motion.settle(reduceMotion) : nil, value: isOpen)
        .tint(Palette.ink)
        .background(PrivacyCover(
            isUp: awaitsGate || Self.isCovered(
                model.phase, scene: scenePhase, isSigning: model.session?.signer.isSigning == true),
            isWaiting: awaitsGate && scenePhase == .active))
    }

    /// Back from the background, and the gate has not said yet that the session still runs.
    private var awaitsGate: Bool { model.session?.awaitsGate == true }

    private var isOpen: Bool {
        if case .ready = model.phase { true } else { false }
    }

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

/// The moment before it is known which screen comes: the mark where the lock screen has it, and a sign
/// of work only when it takes longer than that.
private struct LaunchView: View {
    @State private var isSlow = false

    var body: some View {
        FootedPage(anchor: .center) {
            RingMark().padding(.bottom, 8)
        } foot: {
            ProgressView()
                .frame(minHeight: 44)
                .opacity(isSlow ? 1 : 0)
                .accessibilityLabel("Opening eido")
        }
        .task {
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { isSlow = true }
        }
    }
}
