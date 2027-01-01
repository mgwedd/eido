import Foundation

/// What this iPhone can do with an action of the Mac's, and where the rest is done.
enum SetupActionWords {
    static let onMac = "Open this in eido on your Mac."

    /// The card an `open` action of `feature` names, or nil for one this app does not have. Alerts of a
    /// browser are turned on beside its passkeys; those of this iPhone are with its look.
    static func card(_ thing: String, _ params: [String: String], of feature: String? = nil) -> ThingRef? {
        if feature == alerts, thing == ThingKind.devices.rawValue { return ThingRef(.look) }
        guard let kind = ThingKind(rawValue: thing), Thing.of(kind) != nil else { return nil }
        return ThingRef(kind, params)
    }

    private static let alerts = "alerts"

    /// How a step is done, where the button does not say it all. Alerts of this app need no Home
    /// Screen icon of the web app.
    static func how(_ at: StepAt) -> String? {
        if case .open(label: _, thing: ThingKind.devices.rawValue, params: _) = at.step.action, at.feature.id == alerts {
            return nil
        }
        return at.step.how
    }

    private static let privacy = "Privacy & Security"

    /// Where a pane of System Settings is, with the names macOS shows (`MAC_PANES`). A pane this app
    /// does not know still says which app it is in; `place`, the server's own words, names the row.
    static func path(to pane: String) -> String {
        (["System Settings on your Mac"] + names(of: pane)).joined(separator: " > ")
    }

    /// The row to look for, or nil where the pane is one switch, named like the pane itself.
    static func row(_ place: String, in pane: String) -> String? { names(of: pane).last == place ? nil : place }

    private static func names(of pane: String) -> [String] {
        switch pane {
        case "automation": [privacy, "Automation"]
        case "calendars": [privacy, "Calendars"]
        case "contacts": [privacy, "Contacts"]
        case "reminders": [privacy, "Reminders"]
        case "full-disk-access": [privacy, "Full Disk Access"]
        case "login-items": ["General", "Login Items & Extensions"]
        case "filevault": [privacy, "FileVault"]
        case "storage": ["General", "Storage"]
        default: []
        }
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

    /// An address starts with its kind, which a person need not know.
    private static let mailto = "mailto:"

    /// What stands in an empty field: the hint as a person would type it.
    static func typedHint(_ hint: String?) -> String {
        guard let hint else { return "" }
        return hint.hasPrefix(mailto) ? String(hint.dropFirst(mailto.count)) : hint
    }

    /// True for a field that wants an email address.
    static func isEmail(_ field: SetupAction.Field) -> Bool { field.hint?.contains("@") == true }

    /// The value for each field, the fixed one or what was typed. The Mac checks the rest.
    static func settings(_ fields: [SetupAction.Field], typed: [String: String]) -> [GateActs.Setting] {
        fields.map { GateActs.Setting(key: $0.key, value: $0.value ?? value(typed[$0.key], for: $0)) }
    }

    private static func value(_ typed: String?, for field: SetupAction.Field) -> String {
        let text = (typed ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasKind = ["mailto:", "https:"].contains { text.lowercased().hasPrefix($0) }
        return field.hint?.hasPrefix(mailto) == true && !text.isEmpty && !hasKind ? mailto + text : text
    }

    /// What keeps a field from being sent: it is empty, or no email address where one is asked for.
    static func problems(_ fields: [SetupAction.Field], typed: [String: String]) -> [String: String] {
        let found = fields.filter { $0.value == nil }.compactMap { field -> (String, String)? in
            let sent = value(typed[field.key], for: field)
            if sent.isEmpty { return (field.key, "Fill this in.") }
            let isWhole = !isEmail(field) || sent.hasPrefix("https:") || isAddress(sent)
            return isWhole ? nil : (field.key, "Type a whole email address.")
        }
        return Dictionary(found, uniquingKeysWith: { first, _ in first })
    }

    private static func isAddress(_ text: String) -> Bool {
        text.range(of: #"^(mailto:)?[^\s@:]+@[^\s@]+\.[^\s@.]+$"#, options: .regularExpression) != nil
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
}
