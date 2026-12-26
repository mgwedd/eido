import Foundation

/// What the picture of the connections shows: one node for each connection, or one node for what
/// stopped several of them at once.
struct ConnectionNode: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case connector(Connector)
        /// Something that stopped several connections: drawn once, with their names behind it.
        case cause([Connector])
    }

    let id: String
    let name: String
    let symbol: String
    let state: FlowState
    /// The state in one or two words, under the name.
    let status: String
    let problem: ConnectorProblem?
    let kind: Kind

    /// The connections this node stands for.
    var connectors: [Connector] {
        switch kind {
        case .connector(let connector): [connector]
        case .cause(let connectors): connectors
        }
    }

    /// The connections a shared cause holds up. Empty for a connection of its own.
    var behind: [Connector] { if case .cause(let connectors) = kind { connectors } else { [] } }

    /// "Proton Mail", "Proton Calendar".
    var memberNames: [String] { behind.map { KnownConnector.of($0.name).name } }

    /// What VoiceOver says for the node.
    var spoken: String {
        ([name, status] + memberNames.map { "\($0) waits for it" }).joined(separator: ", ")
    }
}

/// The connections in the order they are shown: what stopped, what waits for the owner, what
/// works, and apart from them what is not connected.
struct ConnectionMap: Equatable, Sendable {
    let nodes: [ConnectionNode]
    let unconnected: [KnownConnector]

    init(_ settings: ConnectorSettings, now: Date) {
        let known = KnownConnector.all.map(\.id)
        // What the app does not know comes last, by the name it was sent with.
        let order = known + settings.connectors.map(\.name).filter { !known.contains($0) }
        let connected = order.compactMap { settings.connector($0) }.filter(\.isSetUp)
        unconnected = order.filter { id in !connected.contains { $0.name == id } }.map(KnownConnector.of)

        var left = connected
        var found: [ConnectionNode] = []
        func share(_ id: String, _ name: String, _ symbol: String, _ problem: ConnectorProblem, _ behind: [Connector]) {
            found.append(ConnectionNode(
                id: id, name: name, symbol: symbol, state: .stopped, status: "Stopped", problem: problem,
                kind: .cause(behind)))
            left.removeAll { connector in behind.contains { $0.name == connector.name } }
        }

        if ConnectorProblem.macIsOffline(connected) {
            share("cause-internet", "Your Mac's internet", "wifi.slash", ConnectorProblem(
                why: "Your Mac has no internet.", step: "eido catches up by itself when it is back.", needsOwner: false),
                left.filter(\.isUnreachable))
        }
        let signedOut = left.filter(\.needsMacSignIn)
        if signedOut.count > 1 {
            share("cause-signed-out", "Your Mac", "laptopcomputer", ConnectorProblem(
                why: "Your Mac is signed out.", step: "They come back when you sign in on your Mac.", needsOwner: true),
                signedOut)
        }
        let bridge = left.filter { KnownConnector.bridge.contains($0.name) && $0.pausedByChange == nil }
        let bridgeProblems = bridge.compactMap { ConnectorProblem.of($0, now: now) }
        if bridge.count > 1, bridgeProblems.count == bridge.count,
           let problem = bridgeProblems.first(where: \.needsOwner) ?? bridgeProblems.first {
            share("cause-bridge", "Proton Bridge", "cable.connector", problem, bridge)
        }
        found += left.map { Self.node($0, now: now) }
        nodes = found.filter { $0.state == .stopped } + found.filter { $0.state == .waiting }
            + found.filter { $0.state == .done }
    }

    private static func node(_ connector: Connector, now: Date) -> ConnectionNode {
        let known = KnownConnector.of(connector.name)
        let problem = ConnectorProblem.of(connector, now: now)
        let state: FlowState
        let status: String
        if connector.pausedByChange != nil {
            state = .waiting
            status = "Paused, it changed"
        } else if let problem {
            state = .stopped
            status = problem.needsOwner ? "Stopped" : "Not answering"
        } else if connector.waitingUpdate != nil {
            state = .waiting
            status = "Works, a change waits"
        } else {
            state = .done
            status = synced(connector.lastSuccessAt, now: now)
        }
        return ConnectionNode(
            id: connector.name, name: known.name, symbol: known.symbol, state: state, status: status,
            problem: problem, kind: .connector(connector))
    }

    /// "Synced 4 min ago".
    static func synced(_ at: String?, now: Date) -> String {
        guard let at = at.flatMap(ISODate.parse) else { return "Not synced yet" }
        let minutes = Int(now.timeIntervalSince(at) / 60)
        if minutes < 1 { return "Synced just now" }
        if minutes < 60 { return "Synced \(minutes) min ago" }
        if minutes < 24 * 60 { return "Synced \(minutes / 60) h ago" }
        return "Synced \(minutes / (24 * 60)) d ago"
    }

    /// The node for an id, which may name one of the connections behind a shared cause.
    func node(_ id: String?) -> ConnectionNode? {
        guard let id else { return nil }
        return nodes.first { $0.id == id } ?? nodes.first { node in node.connectors.contains { $0.name == id } }
    }

    /// "1 needs you", "Everything works".
    var title: String {
        let asking = nodes.filter { $0.state == .waiting || $0.problem?.needsOwner == true }.count
        if asking > 0 { return asking == 1 ? "1 connection needs you" : "\(asking) connections need you" }
        if nodes.isEmpty { return "Nothing is connected yet" }
        if let first = nodes.first, first.state == .stopped { return "\(first.name): \(first.status.lowercased())" }
        return "Every connection works"
    }
}

/// The sign-ins the Mac can start with Google. Gmail may have a second one that only reads.
enum GoogleSignIn: String, Equatable, Sendable {
    case gmail
    case gmailRead = "gmail-read"
    case drive

    var connector: String { self == .drive ? "drive" : "gmail" }

    /// The part of the Mac's Google set-up that signs in, as the gate names it.
    var client: String { self == .gmail ? "write" : "read" }

    var title: String { self == .gmailRead ? "Gmail, read only" : KnownConnector.of(connector).name }
}

/// What one tap does about a connection. Everything else is a step on the Mac, said in words.
enum ConnectionStep: Equatable, Sendable {
    /// Read what changed, then allow it or keep it as it is.
    case review
    /// Things and Apple Calendar need no password: one approval turns them on and checks them.
    case connect(isAgain: Bool)
    /// Google's own sign-in page, one for each sign-in that is needed.
    case google([GoogleSignIn])
    case onMac(String)

    static let needNoPassword: Set<String> = ["things", "apple-eventkit"]

    /// The step for one connection, connected or not. Nil when there is nothing to do.
    static func of(_ id: String, in settings: ConnectorSettings, now: Date) -> ConnectionStep? {
        let connector = settings.connector(id)
        if let connector, connector.isSetUp {
            if connector.difference != nil { return .review }
            // Without new rules that fit there is nothing to allow, and nothing else turns it back on.
            if connector.pausedByChange != nil { return nil }
            guard let problem = ConnectorProblem.of(connector, now: now) else { return missingReader(id, settings) }
            // The gate turns a connection back on only when a refused sign-in was the reason.
            let canReturn = connector.enabled || connector.lastError == "auth_failed"
            if needNoPassword.contains(id), canReturn, !connector.needsMacSignIn { return .connect(isAgain: true) }
            if problem.needsOwner, connector.lastError == "auth_failed", let main = GoogleSignIn(rawValue: id) {
                return googleStep(main, settings)
            }
            return nil
        }
        if needNoPassword.contains(id) { return .connect(isAgain: connector != nil) }
        if let main = GoogleSignIn(rawValue: id) { return googleStep(main, settings) }
        return .onMac(firstSetUp(id, reader: settings.messagesReader))
    }

    private static func googleStep(_ main: GoogleSignIn, _ settings: ConnectorSettings) -> ConnectionStep {
        guard settings.googleTargets?[main.rawValue]?.clientIdConfigured != false else {
            return .onMac(googleNotSetUp)
        }
        let reads = main == .gmail && settings.googleTargets?[GoogleSignIn.gmailRead.rawValue]?.clientIdConfigured == true
        return .google(reads ? [main, .gmailRead] : [main])
    }

    static let googleNotSetUp = "Google sign-in is not set up on your Mac yet. Set it up in eido there first."

    /// Gmail can work for sending while its separate reading sign-in is missing.
    private static func missingReader(_ id: String, _ settings: ConnectorSettings) -> ConnectionStep? {
        guard id == "gmail", let reading = settings.googleTargets?[GoogleSignIn.gmailRead.rawValue],
              reading.clientIdConfigured, reading.credentialStored == false else { return nil }
        return .google([.gmailRead])
    }

    private static func firstSetUp(_ id: String, reader: String?) -> String {
        switch id {
        case "proton-mail", "proton-calendar": "It needs the Proton Bridge password. Enter it in eido on your Mac."
        case "simplefin": "It needs a SimpleFIN setup token. Add it in eido on your Mac."
        case "files": "Choose the folders eido may read, in eido on your Mac."
        case "messages": messages(reader)
        default: "Connect it in eido on your Mac."
        }
    }

    private static func messages(_ reader: String?) -> String {
        switch reader {
        case "unreachable": "The Messages reader on your Mac is not answering. It starts when you sign in there."
        case "no_full_disk_access": "On your Mac, allow the Messages reader Full Disk Access."
        case "ready": "On your Mac, run “pnpm stack:gate connect messages”."
        default: "The Messages reader is not installed on your Mac yet."
        }
    }
}
