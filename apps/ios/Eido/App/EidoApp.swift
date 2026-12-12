import SwiftUI

@main
struct EidoApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate
    @State private var model: AppModel
    @State private var push: PushCoordinator
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let model = AppModel(dependencies: .live())
        let push = PushCoordinator(
            gate: { [weak model] in model?.gateClient() }, origin: { [weak model] in model?.origin },
            system: LivePushSystem(), sessionRefused: { [weak model] in await model?.refreshSession() })
        PushBridge.shared.coordinator = push
        model.signingOut = { [weak push] in await push?.signOut() }
        _model = State(initialValue: model)
        _push = State(initialValue: push)
    }

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(.dark)
                .task { await model.start() }
                .onChange(of: model.phase) { _, phase in
                    Task { await push.phaseChanged(phase) }
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { Task { await model.refreshSession() } }
                    if phase == .background { model.pauseVoice() }
                }
                .alert(
                    push.notice?.title ?? "", isPresented: noticeShown, presenting: push.notice
                ) { _ in
                    Button("OK") {}
                } message: { notice in
                    Text(notice.message)
                }
        }
    }

    private var noticeShown: Binding<Bool> {
        Binding(get: { push.notice != nil }, set: { if !$0 { push.dismissNotice() } })
    }
}
