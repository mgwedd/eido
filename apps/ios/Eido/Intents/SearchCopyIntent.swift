import AppIntents
import Foundation

/// Takes a search from Siri or a shortcut to the copy. It can come before the app has made its parts, and
/// then waits for them.
@MainActor
final class AwayDoor {
    static let shared = AwayDoor()

    weak var away: AwayModel? {
        didSet {
            guard let away, let words = waiting else { return }
            waiting = nil
            open(away, words)
        }
    }

    private var waiting: String?

    func search(_ words: String) {
        guard let away else {
            waiting = words
            return
        }
        open(away, words)
    }

    private func open(_ away: AwayModel, _ words: String) {
        // As much as a search takes.
        let words = String(words.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
        Task { await away.open(.asked, search: words) }
    }
}

/// "Search my eido copy" in Siri and Shortcuts: opens the app at a search through the copy on this iPhone.
/// The app asks for Face ID before it shows anything, and the shortcut gets nothing back.
struct SearchCopyIntent: AppIntent {
    static let title: LocalizedStringResource = "Search my eido copy"
    static let description = IntentDescription(
        "Opens eido at a search through the copy on this iPhone. It works without your Mac. What it finds stays in the app.")
    static let openAppWhenRun = true

    @Parameter(title: "Words", requestValueDialog: "What do you want to look for?")
    var words: String

    @MainActor
    func perform() async throws -> some IntentResult {
        AwayDoor.shared.search(words)
        return .result()
    }
}
