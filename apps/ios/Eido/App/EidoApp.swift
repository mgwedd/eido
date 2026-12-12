import SwiftUI

@main
struct EidoApp: App {
    @State private var model = AppModel(dependencies: .live())
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(.dark)
                .task { await model.start() }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active { Task { await model.refreshSession() } }
                    if phase == .background { model.pauseVoice() }
                }
        }
    }
}
