import Foundation

/// The Mac answers some things about an update in codes. These are their few words; why an update went
/// wrong and what to do about it come from the Mac's own checks.
enum UpdateWords {
    /// A version as people can compare it.
    static func short(_ commit: String) -> String { String(commit.prefix(7)) }

    /// The parts of an update in the order they run. Going back is outside it.
    static let phases = ["getting", "building", "stopping", "copying", "trying", "starting"]

    static func phase(_ phase: String) -> String {
        switch phase {
        case "getting": "Getting the new version"
        case "building": "Building it. eido keeps working"
        case "stopping": "Stopping the old version"
        case "copying": "Copying your data, to be able to go back"
        case "trying": "Trying the new version"
        case "starting": "Starting the new version"
        case "going-back": "Going back to the version before"
        default: "eido is updating"
        }
    }

    /// How an update ended, where the Mac's own words for it are not there.
    static func ending(_ result: String) -> String {
        switch result {
        case "installed": "eido is updated"
        case "nothing_changed": "The last update stopped before it changed anything"
        case "went_back": "The last update did not work, so eido went back to the version before it"
        case "stuck": "The last update did not finish"
        default: "The last update ended in a way this app does not know"
        }
    }

    /// What it cost, where the Mac's own words for it are not there. Nil when nothing was lost.
    static func cost(_ last: EidoUpdate.Last) -> String? {
        last.lost == true ? "What you asked, added or changed in the app while the new version ran was not kept." : nil
    }

    static func mark(_ result: String) -> SetupMark {
        switch result {
        case "installed", "nothing_changed": .so
        case "stuck": .stopped
        default: .waits
        }
    }

    static func lookProblem(_ code: String) -> String {
        switch code {
        case "offline": "Your Mac could not reach GitHub."
        case "github_refused": "GitHub did not answer. It limits how often anyone may ask."
        case "checks_waiting": "A newer version is still being tested. Look again later."
        case "checks_failed": "The newest version did not pass its tests, so it is held."
        case "not_on_main": "The version on your Mac is not one eido was released with, so it can't be updated here."
        default: "Looking for updates did not work."
        }
    }

    /// What a problem of the Mac's checks is called for this code of the updater: `went_back` is
    /// `updates.last/went-back`.
    static func problem(_ check: String, _ code: String, in problems: [SetupProblem]) -> SetupProblem? {
        problems.first { $0.check == check && $0.code == code.replacingOccurrences(of: "_", with: "-") }
    }

    /// That this very version did not work here before. Nil when it did not.
    static func lastTime(_ update: EidoUpdate) -> String? {
        guard let offer = update.offer else { return nil }
        let known = update.last.map { $0.commit == offer.commit && $0.result == "went_back" } ?? false
        return known || update.wentBackFrom == offer.commit ? "eido went back from this version last time." : nil
    }

    /// The news in its three groups, without the empty ones. A kind this app does not know comes last.
    static func groups(_ news: [EidoUpdate.News]) -> [(title: String, items: [EidoUpdate.News])] {
        let known = [("new", "New"), ("better", "Better"), ("fixed", "Fixed")]
        let named = known.map { kind, title in (title: title, items: news.filter { $0.kind == kind }) }
        let others = news.filter { item in !known.contains { $0.0 == item.kind } }
        return (named + [(title: "Also", items: others)]).filter { !$0.items.isEmpty }
    }

    /// What someone has to know before they approve `offer`.
    static func before(_ offer: EidoUpdate.Offer) -> [String] {
        var lines = [
            "Your Mac tries the new version first. If it does not work, eido goes back to the one you have.",
            "eido is away for about a minute while it restarts.",
        ]
        if offer.databaseChanges {
            lines.append("This version stores your data in a new form. A copy is made first, so eido can go back.")
        }
        if !offer.testsNotRun.isEmpty { lines.append("Tests not run: \(offer.testsNotRun.joined(separator: ", ")).") }
        return lines
    }

    /// Why an approval did not start an update.
    static func failure(_ problem: ControlProblem) -> String {
        switch problem {
        case .different:
            "Your Mac prepared something other than what was shown, so nothing was signed. Check what is shown now, then try again."
        case .cancelled: "Not approved. Nothing was installed."
        case .refused("not_found"): "Your Mac no longer offers this version. Look again."
        case .refused("stale"): "The approval waited too long, or another one was asked for. Nothing was installed. Try again."
        case .refused("busy"): "An update or a restart is already running on your Mac."
        case .refused("unsupported_platform"): "eido can't update itself from here on this Mac."
        case .refused("supervisor_unavailable"):
            "The part that keeps eido running is not answering on your Mac. Nothing was installed."
        default: problem.message
        }
    }
}
