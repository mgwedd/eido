import BackgroundTasks
import SwiftUI
import UIKit

/// When the copy meets the Mac, and when it closes.
struct PocketLife: ViewModifier {
    let pocket: Pocket
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content
            .environment(pocket)
            .task {
                await pocket.load()
                await meet()
            }
            .onChange(of: model.session == nil) { _, hasEnded in
                Task {
                    // The app locked, and the copy is part of what it locks.
                    if hasEnded { await pocket.close() }
                    await meet()
                }
            }
            .onChange(of: scenePhase) { _, phase in
                Task {
                    switch phase {
                    case .active: await meet()
                    case .background:
                        await pocket.close()
                        PocketVisits.plan(for: pocket)
                    default: break
                    }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
                Task { await pocket.trim() }
            }
    }

    /// New files need no session. What the gate has to say, and the outbox, do.
    private func meet() async {
        if let session = model.session { await pocket.meet(session) } else { await pocket.collect() }
    }
}

/// The visits to the Mac that iOS makes for the app while it is not in use. They collect sealed files
/// and open none, so they also work while the iPhone is locked.
enum PocketVisits {
    /// Short, now and then.
    static let refresh = "dev.eido.Eido.pocket.refresh"
    /// Long, while it charges: a first copy, or many new files.
    static let collect = "dev.eido.Eido.pocket.collect"

    /// Has to be called before the app has finished launching.
    @MainActor
    static func register(_ pocket: Pocket) {
        for name in [refresh, collect] {
            // On the main queue, where the handler belongs.
            BGTaskScheduler.shared.register(forTaskWithIdentifier: name, using: .main) { task in
                let visit = Visit(task: task)
                MainActor.assumeIsolated { visit.run(pocket) }
            }
        }
    }

    /// Asks iOS for the next visits. It decides when, and whether. Without a copy there is nothing to visit for.
    @MainActor
    static func plan(for pocket: Pocket) {
        guard pocket.record.copy != nil else {
            for name in [refresh, collect] { BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: name) }
            return
        }
        let short = BGAppRefreshTaskRequest(identifier: refresh)
        short.earliestBeginDate = Date(timeIntervalSinceNow: 30 * 60)
        let long = BGProcessingTaskRequest(identifier: collect)
        long.requiresExternalPower = true
        long.requiresNetworkConnectivity = true
        // Refused where background refresh is off. The copy is then brought up to date whenever the app opens.
        for request in [short, long] { try? BGTaskScheduler.shared.submit(request) }
    }

    /// `BGTask` may be finished from any thread, which its type does not say.
    private struct Visit: @unchecked Sendable {
        let task: BGTask

        @MainActor
        func run(_ pocket: Pocket) {
            let work = Task {
                await pocket.load()
                let outcome = await pocket.collect()
                PocketVisits.plan(for: pocket)
                switch outcome {
                case .whole, .off, .turnedOff: task.setTaskCompleted(success: true)
                default: task.setTaskCompleted(success: false)
                }
            }
            // What came by then stays, and the next visit goes on from there.
            // It can be called from any thread, so it belongs to none.
            task.expirationHandler = { @Sendable in work.cancel() }
        }
    }
}
