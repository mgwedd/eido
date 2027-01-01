import Foundation

/// Why a connection does not work, in plain words, with the one step that fixes it, from what the gate
/// says of the connection alone. The setup and the health card draw the Mac's own words instead.
struct ConnectorProblem: Equatable, Sendable {
    let why: String
    let step: String
    /// It stays broken until the owner acts. False when eido tries again by itself.
    let needsOwner: Bool

    /// Nil when it works, and when it is not connected at all: that is a choice, not a problem.
    static func of(_ connector: Connector, now: Date) -> ConnectorProblem? {
        guard connector.isSetUp else { return nil }
        let name = connector.name
        if let drift = connector.pausedByChange { return changed(connector, drift) }
        if !connector.enabled {
            if connector.lastError == "auth_failed" { return accessRefused(name) }
            return ConnectorProblem(
                why: "eido turned \(KnownConnector.of(name).name) off.",
                step: "It stays off until its access is approved again.", needsOwner: false)
        }
        if connector.needsMacSignIn {
            return name == "messages"
                ? ConnectorProblem(
                    why: "The Messages reader is not running on your Mac.",
                    step: "It starts when you sign in on your Mac.", needsOwner: true)
                : ConnectorProblem(why: "Your Mac is signed out.", step: "Sign in on your Mac.", needsOwner: true)
        }
        return connector.isHealthy ? nil : failing(connector, now: now)
    }

    /// The service refused eido, so only a new sign-in or permission helps.
    static func accessRefused(_ name: String) -> ConnectorProblem {
        func refused(_ why: String, _ step: String) -> ConnectorProblem {
            ConnectorProblem(why: why, step: step, needsOwner: true)
        }
        switch name {
        case "messages":
            return refused(
                "The Messages reader is not allowed to read your messages.",
                "On your Mac, allow the Messages reader Full Disk Access, then run “pnpm stack:gate connect messages”.")
        case "apple-eventkit":
            return refused(
                "Your Mac does not let eido read Calendar and Reminders.",
                "On your Mac, allow Eido Helper in Privacy & Security. Then reconnect here.")
        case "things":
            return refused(
                "Your Mac does not let eido use Things.",
                "On your Mac, open System Settings > Privacy & Security > Automation and turn on Things under “node”, the program that runs eido. Then reconnect here.")
        case "simplefin":
            return refused(
                "SimpleFIN refused eido's access.", "It needs a new setup token. Add it in eido on your Mac.")
        case "proton-mail", "proton-calendar":
            return refused(
                "Proton Bridge refused the password.", "Enter the Bridge password again, in eido on your Mac.")
        case "gmail", "drive":
            return refused("Google refused eido's access.", "Sign in again.")
        default:
            return refused(
                "\(KnownConnector.of(name).service) refused eido's access.", "Sign in again, in eido on your Mac.")
        }
    }

    private static func changed(_ connector: Connector, _ drift: Connector.Drift) -> ConnectorProblem {
        // Rules older than eido's own copy are recorded as an empty list: what a tool may do, an address or a limit changed.
        let updated = drift.added.isEmpty && drift.removed.isEmpty
        let shown = KnownConnector.of(connector.name).name
        return ConnectorProblem(
            why: updated
                ? "An eido update changed its rules for \(shown), so eido paused it."
                : "What \(shown) can do changed since you approved it, so eido paused it.",
            step: connector.difference == nil ? ConnectionReview.noSetUp : "Review the change to turn it back on.",
            needsOwner: true)
    }

    /// The gate's code for a failure, as a sentence.
    static func why(_ name: String, code: String?) -> String {
        let service = KnownConnector.of(name).service
        switch code {
        case "unreachable": return "Your Mac could not reach \(service)."
        case "auth_failed": return accessRefused(name).why
        case "Daily limit": return "eido used up today's \(KnownConnector.of(name).name) reads."
        case "payment_required": return "\(service) needs a payment before it answers."
        case "rate_limited": return "\(service) asked eido to slow down."
        case "not_open": return "\(service) is not open on your Mac."
        case "timeout" where name == "things": return "Things took too long to answer."
        case "unavailable": return "\(service) is not working right now."
        default: return "\(service) did not answer."
        }
    }

    /// "eido tries again at 3:10 PM.", with the date when that is not today.
    static func retry(_ next: String?, now: Date) -> String {
        guard let next = next.flatMap(ISODate.parse) else { return "eido tries again by itself." }
        if next <= now { return "eido tries again on its next check." }
        let time = next.formatted(date: .omitted, time: .shortened)
        if Calendar.current.isDate(next, inSameDayAs: now) { return "eido tries again at \(time)." }
        return "eido tries again on \(next.formatted(.dateTime.month(.abbreviated).day())) at \(time)."
    }

    private static func failing(_ connector: Connector, now: Date) -> ConnectorProblem {
        let name = connector.name
        let isStuck = connector.health == "open"
        let why = Self.why(name, code: connector.lastError)
        let retry = Self.retry(connector.nextAttemptAt, now: now)
        switch connector.lastError {
        case "Daily limit":
            return ConnectorProblem(why: why, step: "It reads again after midnight.", needsOwner: false)
        case "payment_required":
            return ConnectorProblem(
                why: why, step: "Check your \(KnownConnector.of(name).service) account. \(retry)", needsOwner: true)
        case "unreachable":
            return ConnectorProblem(
                why: why, step: "If this lasts, check your Mac's internet connection. \(retry)", needsOwner: false)
        case "not_open" where name == "things":
            return ConnectorProblem(why: why, step: "Open it there. \(retry)", needsOwner: isStuck)
        case "timeout" where name == "things":
            return thingsSilent(connector, isStuck: isStuck, why: why, retry: retry)
        default: break
        }
        // Bridge is an app on the Mac: when it keeps not answering, it is closed or signed out.
        if KnownConnector.bridge.contains(name), isStuck {
            return ConnectorProblem(
                why: "Proton Bridge is not answering.",
                step: connector.lastError == "handshake_failed"
                    ? "Open Proton Mail Bridge on your Mac. eido connects again within about a minute."
                    : "Check that Proton Mail Bridge is running on your Mac. \(retry)",
                needsOwner: true)
        }
        return ConnectorProblem(why: why, step: retry, needsOwner: false)
    }

    /// Things answers one question at a time. A slow answer now and then is a long list; when it
    /// has never answered, or not once lately, something on the Mac's screen is usually in the way.
    private static func thingsSilent(
        _ connector: Connector, isStuck: Bool, why: String, retry: String
    ) -> ConnectorProblem {
        guard isStuck || connector.lastSuccessAt == nil else {
            return ConnectorProblem(why: why, step: "That can happen with long lists. \(retry)", needsOwner: false)
        }
        return ConnectorProblem(
            why: "Things is not answering.",
            step: "Look at your Mac's screen. If macOS asks whether “node” may control Things, allow it. If Things is showing a message, close it. \(retry)",
            needsOwner: true)
    }

    /// Whether the Mac itself has no internet, and not one service: it could not reach two of them.
    /// Gmail is read every few minutes, so when it works the others' failures are older than that.
    static func macIsOffline(_ connectors: [Connector]) -> Bool {
        let services = Set(connectors.filter(\.isUnreachable).map { KnownConnector.of($0.name).service })
        return services.count > 1
            && !connectors.contains { $0.name == "gmail" && $0.enabled && $0.isHealthy }
    }
}
