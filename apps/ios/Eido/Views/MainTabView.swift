import SwiftUI

/// Today, Queue, Ask and Activity, as on the design's phone tab bar. Only Ask is native; the
/// others open the web app, which signs approvals.
struct MainTabView: View {
    let model: AppModel
    let queue: QueueBadge

    var body: some View {
        TabView {
            Tab("Today", systemImage: "sun.max") {
                HandoffView(destination: .today, model: model)
            }
            Tab("Queue", systemImage: "tray") {
                HandoffView(destination: .queue, model: model)
            }
            .badge(queue.count)
            Tab("Ask", systemImage: "bubble.left.and.text.bubble.right") {
                if let ask = model.ask, let voice = model.voice, let core = model.coreClient() {
                    AskView(ask: ask, voice: voice, core: core, model: model)
                }
            }
            Tab("Activity", systemImage: "clock.arrow.circlepath") {
                HandoffView(destination: .activity, model: model)
            }
        }
    }
}
