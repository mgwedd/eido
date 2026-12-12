import SwiftUI

/// A screen that lives in the web app. Approvals are signed there, so the app opens it rather
/// than draw a copy.
enum WebDestination: Equatable {
    case today, queue, activity, settings

    var title: String {
        switch self {
        case .today: "Today"
        case .queue: "Queue"
        case .activity: "Activity"
        case .settings: "Settings"
        }
    }

    var path: String {
        switch self {
        case .today: "/"
        case .queue: "/queue"
        case .activity: "/activity"
        case .settings: "/settings"
        }
    }
}

struct HandoffView: View {
    let destination: WebDestination
    let model: AppModel
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                Spacer()
                Button {
                    if let url = model.origin?.url(destination.path) { openURL(url) }
                } label: {
                    Label("Open \(destination.title) in Eido", systemImage: "safari")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                Spacer()
            }
            .frame(maxWidth: .infinity)
            .navigationTitle(destination.title)
        }
    }
}
