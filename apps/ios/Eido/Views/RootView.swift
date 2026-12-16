import SwiftUI

struct RootView: View {
    let model: AppModel
    let queue: QueueBadge

    var body: some View {
        switch model.phase {
        case .launching:
            ProgressView().controlSize(.large)
        case .enrolment:
            EnrolmentView(model: model)
        case .recoveryKey(let key):
            RecoveryKeyView(recoveryKey: key, onSaved: model.recoveryKeySaved)
        case .locked:
            UnlockView(model: model)
        case .ready:
            MainTabView(model: model, queue: queue)
        }
    }
}
