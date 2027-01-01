import Foundation

/// One connection as the gate reports it (`GateConnectorSetting`), without what the app does not
/// show. A health the app does not know counts as not working.
struct Connector: Decodable, Equatable, Sendable {
    /// What a connection can do that was not approved, and what it no longer can.
    struct Drift: Decodable, Equatable, Sendable {
        let added: [String]
        let removed: [String]
    }

    /// Newer rules for a connection that still runs on its old ones.
    struct Update: Decodable, Equatable, Sendable {
        let manifestHash: String
        let added: [String]
        let removed: [String]
    }

    let name: String
    let enabled: Bool
    let health: String
    let unavailable: String?
    let lastError: String?
    let nextAttemptAt: String?
    let lastSuccessAt: String?
    /// Whether the Mac holds this connection's sign-in. Nil for one that needs none, and when the
    /// Mac can't say.
    let credentialStored: Bool?
    let accountEmail: String?
    let drift: Drift?
    let update: Update?

    var isHealthy: Bool { health == "healthy" }

    /// The gate keeps the row of a connection whose sign-in was removed, so a row alone does not
    /// mean connected.
    var isSetUp: Bool { credentialStored != false }

    /// Paused because what it can do changed.
    var pausedByChange: Drift? { enabled ? nil : drift }

    /// It works, and its newer rules wait for the owner.
    var waitingUpdate: Update? { enabled ? update : nil }

    /// All that differs between the rules it was approved with and the ones that wait, line by line.
    /// Nil for a paused connection whose new rules the Mac does not have yet: then nothing can be allowed.
    var difference: Update? { waitingUpdate ?? (pausedByChange == nil ? nil : update) }

    /// It answers only while someone is signed in on the Mac, and nobody is.
    var needsMacSignIn: Bool { enabled && unavailable == "session_unavailable" }

    /// The Mac reached nothing: usually it has no internet.
    var isUnreachable: Bool { enabled && lastError == "unreachable" }
}

/// `GET /api/gate/connector-settings`.
struct ConnectorSettings: Decodable, Equatable, Sendable {
    struct GoogleClient: Decodable, Equatable, Sendable {
        let clientIdConfigured: Bool
        let credentialStored: Bool?
    }

    let connectors: [Connector]
    let asOf: String?
    let googleTargets: [String: GoogleClient]?
    let messagesReader: String?

    func connector(_ name: String) -> Connector? { connectors.first { $0.name == name } }
}

/// The last sync of one connection, as core reports it since it started.
struct SyncOutcome: Decodable, Equatable, Sendable {
    let name: String
    let outcome: String
    let reason: String?
}

/// A connection's health as the gate answers after it checked it (`GateConnectorHealth`), and as
/// core passes it on with the day's budget.
struct ConnectorHealth: Decodable, Equatable, Sendable {
    struct Row: Decodable, Equatable, Sendable {
        let name: String
        let health: String
        let lastError: String?
        let requestsToday: Int?
        let requestLimit: Int?
        let nextSyncAt: String?
    }

    let connectors: [Row]

    func row(_ name: String) -> Row? { connectors.first { $0.name == name } }
}

/// The connections eido knows, in the order the web app lists them, each with the one name it has on
/// every card.
struct KnownConnector: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    /// Who answers for it, for a sentence about what went wrong.
    let service: String
    let symbol: String

    static let all: [KnownConnector] = [
        KnownConnector(id: "gmail", name: "Gmail", service: "Google", symbol: "envelope"),
        KnownConnector(id: "drive", name: "Google Drive", service: "Google", symbol: "externaldrive"),
        KnownConnector(id: "proton-mail", name: "Proton Mail", service: "Proton Bridge", symbol: "envelope"),
        KnownConnector(id: "proton-calendar", name: "Proton Calendar", service: "Proton Bridge", symbol: "calendar"),
        KnownConnector(id: "simplefin", name: "Bank", service: "SimpleFIN", symbol: "building.columns"),
        KnownConnector(id: "files", name: "Folders", service: "The folder reader", symbol: "folder"),
        KnownConnector(id: "things", name: "Things", service: "Things", symbol: "checklist"),
        KnownConnector(id: "apple-eventkit", name: "Apple Calendar", service: "Apple Calendar", symbol: "calendar"),
        KnownConnector(id: "messages", name: "Messages", service: "The Messages reader", symbol: "message"),
    ]

    /// One the app does not know is shown by the name it was sent with.
    static func of(_ id: String) -> KnownConnector {
        all.first { $0.id == id } ?? KnownConnector(id: id, name: id, service: id, symbol: "link")
    }

    static func name(_ id: String) -> String { ApprovalText.line(of(id).name) }

    /// Both Proton connections go through Proton Bridge, an app on the Mac.
    static let bridge: Set<String> = ["proton-mail", "proton-calendar"]
}
