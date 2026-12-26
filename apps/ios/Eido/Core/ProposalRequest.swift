import Foundation

/// What a request for a change came to (`CoreApiProposalResponse`): what was proposed, or what core
/// has to know first.
struct ProposalResult: Decodable, Equatable, Sendable {
    struct Intent: Decodable, Equatable, Identifiable, Sendable {
        let intentId: String
        let kind: String
        /// The title of a to-do, reminder or event, so the owner can check what their words became.
        let title: String?
        let state: String
        let reason: String?

        var id: String { intentId }
    }

    struct Connector: Decodable, Equatable, Sendable {
        let connector: String
        let label: String
    }

    struct Option: Decodable, Equatable, Sendable {
        let value: String
        let label: String
    }

    struct Choice: Decodable, Equatable, Sendable {
        /// `apple_calendar`, `apple_reminder_list` or `things_list`.
        let target: String
        let options: [Option]
    }

    /// `proposed`, `empty`, `rejected`, `refused`, `needs_connector` or `needs_choice`.
    let status: String
    let intents: [Intent]
    let reason: String?
    /// With `needs_connector`.
    let connectors: [Connector]?
    /// With `needs_choice`.
    let choice: Choice?
}

/// What the owner picked after core asked. A request that core asks about twice is sent with both.
struct ProposalPicks: Encodable, Equatable, Sendable {
    var appleCalendar: String?
    var appleReminderList: String?
    var thingsList: String?

    var isEmpty: Bool { appleCalendar == nil && appleReminderList == nil && thingsList == nil }
}

/// Body of core's `POST /api/core/proposals`: the owner's own words, with what they picked.
struct ProposalRequestBody: Encodable, Equatable, Sendable {
    let text: String
    var connector: String?
    var picks: ProposalPicks?
    /// True for a request the owner spoke, left out for a typed one. Each change that comes of it waits.
    var spoken: Bool?
}

extension CoreClient {
    /// Has core read a request again and propose what it asks for. The model on the Mac takes its time.
    func requestProposals(_ body: ProposalRequestBody) async throws -> ProposalResult {
        try await api.post("/api/core/proposals", body: body, timeout: 180)
    }
}

/// A question core has about a request, with one tap for each answer.
struct ProposalQuestion: Equatable, Sendable {
    enum Target: Equatable, Sendable { case connector, appleCalendar, appleReminderList, thingsList }

    let target: Target
    let text: String
    let options: [ProposalResult.Option]

    /// Nil when nothing is asked, or something this version can't ask about.
    init?(_ result: ProposalResult) {
        // The answer would send the whole request again, with the part that was proposed.
        guard result.intents.isEmpty else { return nil }
        switch (result.status, result.choice?.target) {
        case ("needs_connector", _):
            target = .connector
            text = "Which mail account should this email use?"
            options = (result.connectors ?? []).map { ProposalResult.Option(value: $0.connector, label: $0.label) }
        case ("needs_choice", "apple_calendar"?):
            target = .appleCalendar
            text = "Which calendar should this event go on?"
            options = result.choice?.options ?? []
        case ("needs_choice", "apple_reminder_list"?):
            target = .appleReminderList
            text = "Which reminders list should this reminder go in?"
            options = result.choice?.options ?? []
        case ("needs_choice", "things_list"?):
            target = .thingsList
            text = "Which Things list should this to-do go in?"
            options = result.choice?.options ?? []
        default: return nil
        }
        if options.isEmpty { return nil }
    }
}

/// The words of a request, as on the web.
enum ProposalWords {
    /// "1 done, 2 sent for your approval".
    static func summary(_ intents: [ProposalResult.Intent]) -> String {
        let parts: [(states: Set<String>, words: String)] = [
            (["executed"], "done"), (["proposed", "approved"], "started"), (["pending"], "sent for your approval"),
            (["failed"], "did not go through"), (["rejected"], "not allowed"),
        ]
        return parts.compactMap { part in
            let count = intents.filter { part.states.contains($0.state) }.count
            return count == 0 ? nil : "\(count) \(part.words)"
        }.joined(separator: ", ")
    }

    /// What became of one, with the next step when there is one.
    static func outcome(_ intent: ProposalResult.Intent) -> String {
        switch intent.state {
        case "executed": "Done"
        case "pending": "Waits for you"
        case "failed": "It did not go through. What eido did says why."
        case "rejected": rejected(intent.reason)
        default: "Started. What eido did says when it is done."
        }
    }

    private static func rejected(_ reason: String?) -> String {
        switch reason {
        case "ambiguous_operation": "eido couldn't tell which mail account to use for this email."
        case "no_writer": "eido isn't set up to do this."
        default: "Not allowed, so nothing was done."
        }
    }

    static func state(_ intent: ProposalResult.Intent) -> FlowState {
        switch intent.state {
        case "pending": .waiting
        case "failed", "rejected": .stopped
        default: .done
        }
    }

    /// Why nothing was proposed. Nil when something was, or core asks something first.
    static func nothing(_ result: ProposalResult) -> String? {
        guard result.intents.isEmpty else { return nil }
        return switch result.status {
        case "proposed": nil
        case "empty": "Nothing to do. eido found no action in that request."
        case "rejected": "eido couldn't turn that into an action. Try other words."
        case "refused": refused(result.reason)
        default: ProposalQuestion(result) == nil ? "This could not be sent. Try again." : nil
        }
    }

    private static func refused(_ reason: String?) -> String {
        switch reason {
        case "prompt_too_large": "That request is too long for eido to read. Shorten it and try again."
        default:
            unread(reason).map { "Can't reach \($0) on your Mac. Nothing was proposed." }
                ?? "eido couldn't work on that request. Try again."
        }
    }

    /// The apps on the Mac that could not be read, when the reason says that.
    private static func unread(_ reason: String?) -> String? {
        switch reason {
        case "calendar_unread": "Calendar"
        case "reminders_unread": "Reminders"
        case "calendar_and_reminders_unread": "Calendar and Reminders"
        default: nil
        }
    }

    /// Said under what was proposed when a part of the request was not.
    static func rest(_ result: ProposalResult) -> String? {
        if result.intents.isEmpty { return nil }
        if result.status != "proposed" { return "eido couldn't turn the rest into an action. Ask for it on its own." }
        return unread(result.reason).map { "Can't reach \($0) on your Mac, so that part was not proposed." }
    }

    /// When no clear answer came back. Said beside a way to "What eido did", never beside "Retry".
    static let unclear = "This may have gone through. Look at What eido did before you ask again."

    /// Why a request was turned away. Only for an answer that says so: a request with no clear answer
    /// may have gone through.
    static func failure(_ error: any Error) -> String {
        switch error {
        case APIError.http(_, "rate_limited"):
            "eido has taken all the requests it can this hour. Nothing was proposed. Try again later."
        case APIError.http(let status, _) where status == 401 || status == 403:
            "eido turned this down. Nothing was proposed."
        default: "This could not be sent. Nothing was proposed."
        }
    }
}
