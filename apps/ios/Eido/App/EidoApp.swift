import SwiftUI

@main
struct EidoApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate
    @State private var model: AppModel
    @State private var push: PushCoordinator
    @State private var pocket: Pocket
    @State private var away: AwayModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let dependencies = AppDependencies.live()
        let model = AppModel(dependencies: dependencies)
        let push = PushCoordinator(
            gate: { [weak model] in model?.gateClient() }, open: { [weak model] in model?.session?.chat.show($0) },
            system: LivePushSystem(), sessionRefused: { [weak model] in _ = await model?.refreshSession() },
            isHeld: { [weak model] in model?.session?.awaitsGate == true })
        PushBridge.shared.coordinator = push
        PushBridge.shared.refreshWaiting = { [weak model] in await model?.session?.waiting.refresh() }
        let pocket = Pocket(
            store: .live(), key: SecureEnclavePocketKey.copy, draftKey: SecureEnclavePocketKey.draft,
            signer: dependencies.signer, transport: dependencies.transport,
            origin: { dependencies.store.origin })
        PocketVisits.register(pocket)
        model.forgotten = { [weak pocket] in await pocket?.forget(because: $0) }
        _pocket = State(initialValue: pocket)
        let away = AwayModel(model: model, pocket: pocket)
        AwayDoor.shared.away = away
        _away = State(initialValue: away)
        model.signedOut = { [weak push] gate, cookies in await push?.signOut(from: gate, carrying: cookies) }
        model.sessionConfirmed = { [weak push] in await push?.sessionConfirmed() }
        _model = State(initialValue: model)
        _push = State(initialValue: push)
    }

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .environment(model)
                .modifier(PocketLife(pocket: pocket, model: model, away: away))
                .environment(away)
                .environment(push)
                .preferredColorScheme(model.appearance.colorScheme)
                .task { await model.start() }
                .onChange(of: model.phase) { _, phase in
                    // The demo has no device to send alerts to.
                    guard !model.isDemo else { return }
                    Task { await push.phaseChanged(phase) }
                }
                .onChange(of: model.session?.isBackFromDeciding == true) { _, isBack in
                    if isBack, !model.isDemo { Task { await push.offerAlerts() } }
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active {
                        // Before the cover goes, so a session that ended meanwhile never shows.
                        model.lockIfEnded()
                        Task { await model.returned() }
                    }
                    if phase == .background { model.leftScreen() }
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

extension Appearance {
    /// Nil follows the iPhone.
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}
