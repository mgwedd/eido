import Foundation

/// What a choice lists, read when the form opens and kept in memory only.
struct EditChoices: Equatable, Sendable {
    struct Option: Hashable, Identifiable, Sendable {
        let value: String
        let label: String
        var id: String { value }
    }

    let options: [Option]
    /// The Mac stopped listing at its limit.
    var isPartial = false

    /// The options to show: the listed ones, with the current value first when it is not among them
    /// (a calendar that can't be written any more, a folder past the limit, or nothing read yet), so
    /// opening the form never changes it.
    static func shown(for field: EditField, _ listed: EditChoices?) -> [Option] {
        let options = listed?.options ?? []
        let current = field.initial.text
        guard !options.contains(where: { $0.value == current }) else { return options }
        return [Option(value: current, label: label(of: current, for: field))] + options
    }

    private static func label(of current: String, for field: EditField) -> String {
        switch field.kind {
        case .choice(.mailAccounts): EditAccount(value: current).label
        case .choice(.folders): current.isEmpty ? topLevel : current
        default: "The one it has now"
        }
    }

    private static let topLevel = "Top level"

    /// What a picker's own messages call its options.
    static func noun(_ source: EditField.Source) -> String {
        switch source {
        case .calendars: "calendars"
        case .reminderLists: "lists"
        case .mailAccounts: "accounts"
        case .folders: "folders"
        }
    }

    // MARK: Reading

    static func load(_ source: EditField.Source, from api: APIClient) async throws -> EditChoices {
        switch source {
        case .calendars:
            let targets: Targets = try await api.get("/api/core/apple/targets")
            return EditChoices(options: targets.calendars.map(\.option))
        case .reminderLists:
            let targets: Targets = try await api.get("/api/core/apple/targets")
            return EditChoices(options: targets.reminderLists.map(\.option))
        case .folders(let root):
            let listing: Folders = try await api.get("/api/core/files/folders?root=\(CoreClient.encode(root))")
            let folders = listing.folders.map { Option(value: $0, label: $0) }
            return EditChoices(options: [Option(value: "", label: topLevel)] + folders, isPartial: listing.truncated)
        case .mailAccounts:
            let settings: Connectors = try await api.get("/api/gate/connector-settings")
            return EditChoices(options: settings.connectors.compactMap(\.option))
        }
    }

    /// The calendars and lists the Mac lets eido write to.
    private struct Targets: Decodable {
        struct Target: Decodable {
            let id: String
            let title: String
            var option: Option { Option(value: id, label: title) }
        }

        let calendars: [Target]
        let reminderLists: [Target]
    }

    private struct Folders: Decodable {
        let folders: [String]
        let truncated: Bool
    }

    private struct Connectors: Decodable {
        struct Connector: Decodable {
            let name: String
            let enabled: Bool
            let accountEmail: String?
            /// A newer setup waits for the owner, so it may not be able to send yet.
            let update: JSONValue?

            /// An account eido can send from: a mail connector that is on and whose address is known.
            var option: Option? {
                guard enabled, update == nil, EditAccount.connectors.contains(name), let accountEmail,
                      let account = EditAccount(connector: .string(name), address: .string(accountEmail))
                else { return nil }
                return Option(value: account.value, label: account.label)
            }
        }

        let connectors: [Connector]
    }
}
