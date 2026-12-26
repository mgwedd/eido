import Foundation

/// What this iPhone can do with an action of the Mac's, and where the rest is done.
enum SetupActionWords {
    static let onMac = "Open this in eido on your Mac."

    /// The card an `open` action names, or nil for one this app does not have.
    static func card(_ thing: String, _ params: [String: String]) -> ThingRef? {
        guard let kind = ThingKind(rawValue: thing), Thing.of(kind) != nil else { return nil }
        return ThingRef(kind, params)
    }

    private static let privacy = "Privacy & Security"

    /// Where a pane of System Settings is, with the names macOS shows. A pane this app does not know
    /// still says which app it is in; `place`, the server's own words, names the row.
    static func path(to pane: String) -> String {
        let rest = switch pane {
        case "automation": [privacy, "Automation"]
        case "calendars": [privacy, "Calendars"]
        case "reminders": [privacy, "Reminders"]
        case "full-disk-access": [privacy, "Full Disk Access"]
        case "login-items": ["General", "Login Items & Extensions"]
        case "filevault": [privacy, "FileVault"]
        default: [String]()
        }
        return (["System Settings on your Mac"] + rest).joined(separator: " > ")
    }

    /// The sites eido's own steps send people to. An address anywhere else is shown and never opened.
    private static let sites: Set<String> = [
        "beta-bridge.simplefin.org", "claude.ai", "console.cloud.google.com", "drive.proton.me", "github.com",
        "login.tailscale.com", "nodejs.org", "pass.proton.me", "proton.me", "tailscale.com",
    ]

    /// The page to open for an address the Mac sent, or nil when it has to be shown as text.
    static func page(_ address: String) -> URL? {
        guard let parts = URLComponents(string: address), parts.scheme == "https", parts.user == nil,
              parts.password == nil, parts.port == nil, let host = parts.host, sites.contains(host)
        else { return nil }
        return parts.url
    }

    /// The value for each field: the fixed one, else what was typed. Nil when a field is empty.
    static func settings(_ fields: [SetupAction.Field], typed: [String: String]) -> [GateActs.Setting]? {
        let all = fields.map { field in
            GateActs.Setting(key: field.key, value: field.value ?? trimmed(typed[field.key]))
        }
        return all.contains { $0.value.isEmpty } ? nil : all
    }

    static func empty(_ fields: [SetupAction.Field], typed: [String: String]) -> [String: String] {
        let missing = fields.filter { $0.value == nil && trimmed(typed[$0.key]).isEmpty }
        return Dictionary(missing.map { ($0.key, "Fill this in.") }, uniquingKeysWith: { first, _ in first })
    }

    /// Puts the Mac's reason under the field it is about, with the field's label in place of the
    /// setting's name. Nil when the reason names none of them.
    static func refused(_ fields: [SetupAction.Field], _ reason: String) -> [String: String]? {
        // The longest name first, so one that starts like another is not taken for it.
        let named = fields.sorted { $0.key.count > $1.key.count }.first { reason.contains($0.key) }
        guard let named, let start = reason.range(of: named.key)?.lowerBound else { return nil }
        let words = String(reason[start...]).replacingOccurrences(of: named.key, with: named.ask ?? "This")
        return [named.key: words.hasSuffix(".") ? words : "\(words)."]
    }

    private static func trimmed(_ text: String?) -> String {
        (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
