import SwiftUI

/// The connection that is selected: that it works and since when, or what is wrong and the one step
/// that fixes it.
struct ConnectionDetail: View {
    let model: ConnectionsModel
    let snapshot: ConnectionsModel.Snapshot
    let node: ConnectionNode
    let session: Session

    private var connector: Connector? { if case .connector(let connector) = node.kind { connector } else { nil } }
    private var step: ConnectionStep? {
        connector.flatMap { ConnectionStep.of($0.name, in: snapshot.settings, now: snapshot.now) }
    }
    private var sync: SyncOutcome? { connector.flatMap { one in snapshot.syncs.first { $0.name == one.name } } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let review = model.review, review.connector == node.id {
                ConnectionReviewView(
                    review: review, isAllowing: model.work == .allowing, keep: model.closeReview,
                    allow: { Task { await model.allow() } })
            } else {
                words
                actions
            }
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                StateDot(state: node.state)
                Text(verbatim: headline).font(.headline).foregroundStyle(node.state == .stopped ? Palette.stopped : Palette.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            if let problem = node.problem {
                Text(verbatim: problem.step).foregroundStyle(Palette.ink)
                if let connector, let drift = connector.pausedByChange, connector.difference == nil {
                    ForEach(ConnectionReview.named(drift), id: \.self) { Text(verbatim: $0).modifier(Aside()) }
                }
                if let at = lastSync { Text(verbatim: "Last sync \(at)").modifier(Aside()) }
            } else if connector?.waitingUpdate != nil {
                Text("It keeps working as it is. The changes start once you allow them.").foregroundStyle(Palette.ink)
            } else {
                Text(verbatim: lastSync.map { "Last sync \($0)" } ?? "Not synced yet").modifier(Aside())
            }
            if let account = connector?.accountEmail { Text(verbatim: ApprovalText.line(account)).modifier(Aside()) }
            if node.connectors.contains(where: { $0.name == "proton-calendar" && $0.enabled && !$0.isHealthy }) {
                Text("Invitations wait, and go out when it works again.").modifier(Aside())
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var headline: String {
        if let problem = node.problem { return problem.why }
        return connector?.waitingUpdate == nil ? "\(node.name) works" : "eido has a new set-up for \(node.name)"
    }

    private var lastSync: String? {
        connector?.lastSuccessAt.flatMap(ISODate.parse)?.formatted(date: .abbreviated, time: .shortened)
    }

    @ViewBuilder
    private var actions: some View {
        if let connector, let step {
            ConnectionStepView(id: connector.name, step: step, model: model, isFirstTime: false) {
                Task { await model.openReview(connector) }
            }
        }
        if let sync, sync.outcome == "failed" {
            if sync.reason == "entity_required" {
                WhoseAccounts(model: model, session: session)
            } else if node.problem == nil {
                Text("The last sync did not finish.").foregroundStyle(Palette.ink)
            }
        }
        if node.id == "simplefin", connector?.enabled == true { bank }
    }

    @ViewBuilder
    private var bank: some View {
        let line = snapshot.bank.map(BankSync.line) ?? ""
        if !line.isEmpty { Text(verbatim: line).modifier(Aside()) }
        WorkButton(title: "Sync now", isWorking: model.work == .syncing, style: .outline) {
            Task { await model.syncBank() }
        }
        .disabled(model.work != nil || snapshot.bank.map(BankSync.isSpent) == true)
    }
}

/// Smaller, quieter words under the ones that matter.
struct Aside: ViewModifier {
    func body(content: Content) -> some View {
        content.font(.subheadline).foregroundStyle(Palette.muted).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A button that shows it is at work. Face ID and the Mac can take a while.
struct WorkButton: View {
    let title: String
    let isWorking: Bool
    let style: EidoButtonStyle
    var symbol: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if isWorking { ProgressView() } else if let symbol { Image(systemName: symbol) }
                Text(title)
            }
        }
        .buttonStyle(style)
        .accessibilityLabel(isWorking ? "\(title), working" : title)
    }
}

/// The one step for a connection, connected or not: a button where this iPhone can do it, and
/// words where only the Mac can.
struct ConnectionStepView: View {
    let id: String
    let step: ConnectionStep
    let model: ConnectionsModel
    let isFirstTime: Bool
    let review: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        switch step {
        case .review:
            WorkButton(title: "Review the change", isWorking: model.work == .preparing, style: .primary, action: review)
                .disabled(model.work != nil)
        case .connect(let isAgain):
            WorkButton(
                title: isAgain ? "Reconnect" : "Connect", isWorking: model.work == .connecting, style: .primary,
                symbol: Biometry.here.symbol
            ) {
                Task { await model.connect(id) }
            }
            .disabled(model.work != nil)
        case .google(let targets):
            google(targets)
        case .onMac(let words):
            Text(verbatim: words).foregroundStyle(Palette.ink).frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func google(_ targets: [GoogleSignIn]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(targets, id: \.self) { target in
                WorkButton(
                    title: title(target), isWorking: model.work == .signingIn,
                    style: target == targets.first ? .primary : .outline, symbol: "arrow.up.right"
                ) {
                    Task { if let page = await model.signIn(target) { openURL(page) } }
                }
                .disabled(model.work != nil)
            }
            Text(model.isDemo
                ? "With your own eido this opens Google's page in the browser. The demo skips it and opens nothing."
                : "Opens Google's page in your browser, after \(Biometry.here.name).").modifier(Aside())
        }
    }

    private func title(_ target: GoogleSignIn) -> String {
        if target == .gmailRead { return "Sign in for reading only" }
        return isFirstTime ? "Connect with Google" : "Sign in with Google"
    }
}

/// eido stores nothing from an account until it knows which business it belongs to. Only the
/// owner says so.
private struct WhoseAccounts: View {
    let model: ConnectionsModel
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Nothing is stored yet. Which business do these accounts belong to?").foregroundStyle(Palette.ink)
            if let businesses = model.businesses {
                if businesses.isEmpty {
                    Button("Add a business first") { session.chat.show(ThingRef(.you)) }.buttonStyle(.outline)
                } else {
                    Menu {
                        ForEach(businesses) { business in
                            Button(business.name) { Task { await model.setDefault(business) } }
                        }
                    } label: {
                        Text("Choose a business")
                    }
                    .buttonStyle(.outline)
                    .disabled(model.work != nil)
                }
            } else {
                Text("The businesses could not be read yet.").modifier(Aside())
            }
        }
        .task(id: session.revision) { await model.readBusinesses() }
    }
}
