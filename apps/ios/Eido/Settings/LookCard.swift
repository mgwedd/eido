import SwiftUI
import UIKit

/// How the app looks, whether alerts reach this iPhone, and where to read about eido.
struct LookCard: View {
    let session: Session
    @Environment(AppModel.self) private var app
    @Environment(\.openURL) private var openURL
    @State private var permission: AlertPermission?
    @State private var sender: AlertSender?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            look
            alerts
            about
        }
        .task(id: session.revision) {
            permission = await AlertPermission.read()
            sender = await AlertSender.read(session.gate.api)
        }
    }

    private var look: some View {
        @Bindable var app = app
        return Stacked {
            Text("Look").foregroundStyle(Palette.ink)
        } control: {
            Picker("Look", selection: $app.appearance) {
                ForEach(Appearance.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .labelsHidden()
            .frame(minHeight: 44)
        }
    }

    // MARK: Alerts

    private var alerts: some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingHeader(
                title: "Alerts",
                tip: "An alert says that something waits, did not run or stopped, and nothing about what it is. You read that in the app.")
            if let permission, let sender {
                ThingRows {
                    ThingRow(title: permission.title) { StateDot(state: permission.state) }
                    ThingRow(title: sender.title, detail: sender.detail) {
                        StateDot(state: sender == .ready ? .done : .stopped)
                    }
                }
            } else {
                LoadingNote(isSlow: false)
            }
            Button("Open iPhone settings") {
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
            }
            .buttonStyle(.outline)
        }
    }

    // MARK: About

    private var about: some View {
        ThingRows {
            page("Privacy", "hand.raised", "https://github.com/mgwedd/eido/blob/main/docs/privacy.md")
            page("Help and problems", "questionmark.circle", "https://github.com/mgwedd/eido/issues")
            SettingRow(title: "Version", value: Self.version)
        }
    }

    private func page(_ title: String, _ symbol: String, _ address: String) -> some View {
        ThingRow(title: title, detail: "Opens GitHub in your browser", opens: true, action: {
            if let url = URL(string: address) { openURL(url) }
        }) {
            Image(systemName: symbol).foregroundStyle(Palette.muted).accessibilityHidden(true)
        }
    }

    /// "0.1.0 (12)".
    private static var version: String {
        let info = Bundle.main.infoDictionary
        let number = info?["CFBundleShortVersionString"] as? String ?? ""
        let build = info?["CFBundleVersion"] as? String ?? ""
        return "\(number) (\(build))"
    }
}

extension Appearance {
    var title: String {
        switch self {
        case .system: "Same as iPhone"
        case .light: "Light"
        case .dark: "Dark"
        }
    }
}

extension AlertPermission {
    var state: FlowState {
        switch self {
        case .allowed: .done
        case .notAsked: .waiting
        case .off: .stopped
        }
    }
}

extension AlertSender {
    var title: String {
        switch self {
        case .ready: "Your Mac can send alerts"
        case .notSetUp: "Your Mac can't send alerts yet"
        case .unknown: "Your Mac did not say if it can send alerts"
        }
    }

    var detail: String? {
        self == .notSetUp ? "It has no Apple push key. Add one in eido's settings on your Mac." : nil
    }
}
