import Foundation

/// The owner as core knows them (`CoreApiProfile`).
struct OwnerProfile: Decodable, Equatable, Sendable {
    struct Address: Codable, Equatable, Sendable {
        let address: String
        let label: String
    }

    let displayName: String
    let timezone: String
    let signature: String
    let addresses: [Address]
}

/// Something the owner's accounts, papers and bills can belong to: core calls it an entity.
struct Business: Decodable, Equatable, Identifiable, Sendable {
    enum Kind: String, CaseIterable, Sendable {
        case personal, property, company

        var title: String {
            switch self {
            case .personal: "Personal"
            case .property: "Property"
            case .company: "Company"
            }
        }
    }

    let id: String
    let kind: String
    let name: String
    /// Starts the title of every invitation for it.
    let tag: String
}

struct BusinessList: Decodable, Sendable { let entities: [Business] }

/// The business that accounts with none belong to. Sent back as it is stored.
struct DefaultBusiness: Codable, Equatable, Sendable {
    let entityId: String?

    // A cleared default is `null`, which core tells apart from a missing field.
    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(entityId, forKey: .entityId)
    }

    private enum CodingKeys: String, CodingKey { case entityId }
}

/// An account of a connection, and the business it belongs to.
struct OwnedAccount: Equatable, Identifiable, Sendable {
    let connector: String
    let accountRef: String
    let label: String
    let businessId: String?

    var id: String { "\(connector)\u{0}\(accountRef)" }

    /// Every account a connection reports, and any that still belongs to a business although its
    /// connection no longer reports it, so it can be taken off.
    static func all(reported: [ReportedAccount]?, assigned: [AccountAssignment]) -> [OwnedAccount] {
        func owner(_ connector: String, _ ref: String) -> String? {
            assigned.first { $0.connector == connector && $0.accountRef == ref }?.entityId
        }
        let listed = (reported ?? []).map {
            OwnedAccount(connector: $0.connector, accountRef: $0.accountRef, label: $0.label,
                         businessId: owner($0.connector, $0.accountRef))
        }
        let known = Set(listed.map(\.id))
        let rest = assigned.map {
            OwnedAccount(connector: $0.connector, accountRef: $0.accountRef,
                         label: KnownConnector.of($0.connector).name, businessId: $0.entityId)
        }
        return listed + rest.filter { !known.contains($0.id) }
    }
}

struct ReportedAccount: Decodable, Equatable, Sendable {
    let connector: String
    let accountRef: String
    let label: String
}

struct AccountAssignment: Codable, Equatable, Sendable {
    let connector: String
    let accountRef: String
    let entityId: String
}

/// An account eido sends email from: a mail connection that is on and holds the sign-in it sends with.
struct SendingAccount: Equatable, Identifiable, Sendable {
    /// The connection.
    let id: String
    let address: String?
    /// Newer rules wait for the owner, and until then it may not be able to send.
    let waits: Bool

    private var name: String { KnownConnector.of(id).name }
    var title: String { address ?? name }
    var detail: String { waits ? "\(name) waits for you before it can send" : "Sends your email with \(name)" }

    static func all(in settings: ConnectorSettings) -> [SendingAccount] {
        settings.connectors
            .filter { ["gmail", "proton-mail"].contains($0.name) && $0.enabled }
            .filter { $0.name != "gmail" || settings.googleTargets?["gmail"]?.credentialStored != false }
            .map { SendingAccount(id: $0.name, address: $0.accountEmail, waits: $0.update != nil) }
    }
}

/// Everything on the owner's card.
struct OwnerPage: Equatable, Sendable {
    /// Nil until a name and a time zone were saved once.
    let profile: OwnerProfile?
    let businesses: [Business]
    let accounts: [OwnedAccount]
    /// False when the connections could not be asked for their accounts.
    let accountsAreKnown: Bool
    /// Nil when core did not say; the default itself may be nil.
    let defaultBusiness: DefaultBusiness?
    /// What eido sends email from. Nil when the gate did not say.
    let sendsFrom: [SendingAccount]?

    /// The profile, the businesses and the accounts are the card; the rest is left out when the Mac
    /// can't say.
    static func read(_ core: CoreClient) async throws -> OwnerPage {
        struct Profile: Decodable, Sendable { let profile: OwnerProfile? }
        struct Assignments: Decodable, Sendable { let assignments: [AccountAssignment] }
        struct Accounts: Decodable, Sendable { let accounts: [ReportedAccount] }
        let api = core.api
        async let profile: Profile = api.get("/api/core/profile")
        async let businesses: BusinessList = api.get("/api/core/entities")
        async let assignments: Assignments = api.get("/api/core/entity-assignments")
        async let accounts: Accounts? = try? api.get("/api/core/connectors/accounts")
        async let standard: DefaultBusiness? = try? api.get("/api/core/default-entity")
        async let connections: ConnectorSettings? = try? api.get("/api/gate/connector-settings")
        let reported = await accounts?.accounts
        return OwnerPage(
            profile: try await profile.profile, businesses: try await businesses.entities,
            accounts: OwnedAccount.all(reported: reported, assigned: try await assignments.assignments),
            accountsAreKnown: reported != nil, defaultBusiness: await standard,
            sendsFrom: await connections.map(SendingAccount.all))
    }
}

/// The wording and the checks of the owner's card, ported from the web app's `profile.ts`. Core
/// checks everything again and has the last word.
enum YouText {
    static let longestTag = 24
    static let longestSignOff = 2000

    enum Field: Hashable, Sendable { case name, zone, signOff, address, businessName, tag }

    static let messages: [Field: String] = [
        .name: "Enter a name.", .zone: "Choose a time zone from the list.",
        .signOff: "Keep the sign-off under 2000 characters.", .address: "Enter a full email address.",
        .businessName: "Enter a name on one line.",
        .tag: "Use 1 to 24 characters, no brackets.",
    ]

    static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    static func problems(name: String, signOff: String) -> [Field: String] {
        var found: [Field: String] = [:]
        if trimmed(name).isEmpty { found[.name] = messages[.name] }
        // Core counts as JavaScript does, in UTF-16 units.
        if signOff.utf16.count > longestSignOff { found[.signOff] = messages[.signOff] }
        return found
    }

    static func problems(address: String, others: [String]) -> [Field: String] {
        let typed = trimmed(address)
        guard typed.utf16.count <= 254, isAddress(typed) else { return [.address: messages[.address] ?? ""] }
        if others.contains(where: { $0.lowercased() == typed.lowercased() }) {
            return [.address: "This address is already listed."]
        }
        return [:]
    }

    static func problems(businessName: String, tag: String) -> [Field: String] {
        var found: [Field: String] = [:]
        if trimmed(businessName).isEmpty || businessName.contains(where: \.isNewline) {
            found[.businessName] = messages[.businessName]
        }
        let short = trimmed(tag)
        if short.isEmpty || short.utf16.count > longestTag || short.contains(where: { $0.isNewline || $0 == "[" || $0 == "]" }) {
            found[.tag] = messages[.tag]
        }
        return found
    }

    /// One `@`, a dot in what follows it, and nothing that belongs around an address.
    private static func isAddress(_ text: String) -> Bool {
        let around = CharacterSet(charactersIn: "<>()[],;:\"\\").union(.whitespacesAndNewlines)
        guard text.rangeOfCharacter(from: around) == nil else { return false }
        let halves = text.split(separator: "@", omittingEmptySubsequences: false)
        guard halves.count == 2, !halves[0].isEmpty else { return false }
        let labels = halves[1].split(separator: ".", omittingEmptySubsequences: false)
        return labels.count > 1 && labels.allSatisfy { !$0.isEmpty }
    }

    /// The fields core did not accept, in the card's words. Empty when the reason is no one field's.
    static func problems(from refusal: SettingsRefusal) -> [Field: String] {
        switch refusal.code {
        case "duplicate_tag": return [.tag: "Another business uses this tag."]
        case "duplicate_name": return [.businessName: "Another business uses this name."]
        case "invalid": break
        default: return [:]
        }
        var found: [Field: String] = [:]
        for entry in refusal.fields {
            let field: Field
            switch entry.field {
            case "displayName": field = .name
            case "timezone": field = .zone
            case "signature": field = .signOff
            case "name": field = .businessName
            case "tag": field = .tag
            case let other where other.hasPrefix("addresses"): field = .address
            default: continue
            }
            found[field] = field == .address && entry.message.contains("duplicate")
                ? "This address is already listed." : messages[field]
        }
        return found
    }

    /// Why a business can't be removed, by what still uses it.
    static func stillUsed(_ by: [String]) -> String {
        let names = by.map { table in
            switch table {
            case "documents": "documents"
            case "entity_assignments": "its accounts"
            case "default_entity": "the default for new accounts"
            case "obligations": "bills and dates"
            default: table
            }
        }
        guard let last = names.last else { return "Not removed. Something still uses it." }
        let list = names.count == 1 ? last : "\(names.dropLast().joined(separator: ", ")) and \(last)"
        return "Not removed. Still used by \(list)."
    }

    /// A change core did not take, or did not answer.
    static func notSaved(_ error: any Error) -> String {
        switch error {
        case _ where APIError.isUnclear(error): "No answer came back, so it is not known whether this was saved."
        case let refusal as SettingsRefusal where refusal.status == 401: "You were signed out. Nothing was saved."
        case let refusal as SettingsRefusal where refusal.code == "entity_in_use": stillUsed(refusal.referencedBy)
        default: "Not saved. Try again."
        }
    }

    /// Every time zone this iPhone knows, with the stored one kept when it is not among them.
    static func zones(with stored: String) -> [String] {
        Set(TimeZone.knownTimeZoneIdentifiers).union(["UTC", stored]).filter { !$0.isEmpty }.sorted()
    }
}
