import Foundation

/// The parts of core's `POST /api/core/ask` response (`CoreApiAskResponse`) the app shows.
/// Fields the app does not show (citation excerpts, what a settings proposal says of itself) are not decoded.
struct AskAnswer: Decodable, Equatable, Sendable {
    enum Status: String, Decodable, Sendable { case answered, noMatch = "no_match", refused }

    let status: Status
    let answer: String
    let citations: [Citation]
    let coverage: Coverage
    let figures: [Figure]
    let possiblyTruncated: Bool
    let reason: String?
    /// How core handled the turn. Absent on a turn stored before routing existed, which renders
    /// as a search answer.
    let route: Route?
    /// Changes core offers to propose, each a validated intent. Absent from a core that sends none.
    /// Nothing runs when one is shown: proposing queues it for the owner's signed approval.
    let followUps: [FollowUp]?
    /// Set when the question was a request for a change: what was proposed, or what core asks first.
    var proposalResult: ProposalResult?
    /// Changes to eido's own settings that core put together. None is made until the owner confirms it.
    var proposals: [SettingsProposal]?
    /// The AI outside eido that wrote the answer. Absent, a model on the Mac did.
    var readBy: AskReader?
    /// The AIs outside eido that were sent items for the question and did not write the answer.
    var alsoAsked: [AskReader]?
    /// The memories this turn saved, so that each can be taken back where it was made.
    var remembered: [AskRemembered]?
    /// What the answer says of memories, for where other words stand in place of the answer.
    var memoryNote: String?
    /// The routine the owner's sentence comes to. Nothing is saved until they turn it on.
    var routine: RoutineDraft?

    /// Schema `ask-follow-up`. The intent is passed back to core untouched.
    struct FollowUp: Decodable, Equatable, Sendable {
        let label: String
        let intent: JSONValue
    }

    /// Schema `ask-settings-proposal`: which setting it would change, and how that is signed.
    struct SettingsProposal: Decodable, Equatable, Sendable {
        struct Ceremony: Decodable, Equatable, Sendable {
            let purpose: String
            let target: String
        }

        let ceremony: Ceremony
    }

    /// Schema `ask-route`. A value this app does not know reads as `search`, so a newer core
    /// never breaks the answer: it renders with its search details, as before routes existed.
    enum Route: String, Decodable, Sendable {
        case search, read, propose, chat

        init(from decoder: any Decoder) throws {
            let raw = try? decoder.singleValueContainer().decode(String.self)
            self = raw.flatMap(Route.init(rawValue:)) ?? .search
        }
    }

    struct Citation: Decodable, Equatable, Sendable {
        let tag: String
        let documentId: String
        let source: String
        let sourceRef: String
        let title: String?
        let occurredAt: String?
        let injectionSuspected: Bool
    }

    struct Coverage: Decodable, Equatable, Sendable {
        let searched: Int
        let matched: Int
        let readInFull: Int
        let label: String

        subscript(key: Figure.Key) -> Int {
            switch key {
            case .matched: matched
            case .searched: searched
            case .readInFull: readInFull
            }
        }
    }

    /// A count computed by search, not written by the model.
    struct Figure: Decodable, Equatable, Sendable {
        enum Key: String, Decodable, Sendable { case matched, searched, readInFull }
        let key: Key
        let value: Int
        let location: String
    }
}

/// Something a search found, sent before the answer's first word (`AskFound`).
struct AskFoundItem: Decodable, Equatable, Sendable {
    let documentId: String
    let source: String
    /// Absent when its text looks like it tried to give instructions.
    let title: String?
}

/// Schema `ask-reader`: an AI outside eido that was sent items for a question, and how many.
struct AskReader: Decodable, Equatable, Sendable {
    /// Its id in the owner's access rules.
    let party: String
    let items: Int
}

struct AskRequest: Encodable, Sendable {
    let question: String
    /// The thread the question continues. Omitted, core uses its default thread.
    let conversationId: String?
    /// True for a question the owner spoke, left out for a typed one. The answer is read aloud, where
    /// nothing says who read an item, so core asks no AI outside eido, and it lets no change that comes
    /// of it run by itself: each waits for a press.
    let spoken: Bool?
    /// This question's own name, a random UUID in lower case, by which it can be stopped. The same
    /// question sent again has the same one, and core then carries out nothing twice.
    let askId: String?
    /// True when every word of the question was typed in the message box, left out otherwise. Core saves
    /// a memory from no other question.
    let typed: Bool?
    /// The AIs outside eido that the owner agreed to on this iPhone. Always sent, also when there are none:
    /// left out, the settings on the Mac alone would decide.
    let outside: [String]
}

/// Body of core's `POST /api/core/intents` (`GateIntentProposal`): one proposed write. Core takes
/// only `reactive` proposals from this route and the gate tiers the intent itself.
struct IntentProposalRequest: Encodable, Sendable {
    let intent: JSONValue
    let origin = "reactive"
}

/// Core's answer to `POST /api/core/intents` (`GateProposeResult`): where the intent landed.
struct IntentProposalResult: Decodable, Equatable, Sendable {
    enum Tier: String, Decodable, Sendable { case auto, approval, forbidden }

    let id: String
    let tier: Tier
    let state: String
}

/// The parts of core's `GET /api/core/conversations` response (`CoreApiConversationList`) the app
/// reads: the threads, most recently active first.
struct ConversationList: Decodable, Equatable, Sendable {
    let conversations: [Summary]

    struct Summary: Decodable, Equatable, Sendable {
        let id: String
    }
}

struct ConversationSearchResponse: Decodable, Equatable, Sendable {
    let hits: [Hit]

    struct Hit: Decodable, Equatable, Sendable {
        enum Kind: String, Decodable, Sendable { case raw, digest }
        let conversationId: String
        let turnId: String?
        let kind: Kind
        let snippet: String
        let score: Double
    }
}

struct Conversation: Decodable, Equatable, Sendable {
    let id: String
    let conversationId: String
    let turns: [Turn]

    struct Turn: Decodable, Equatable, Sendable {
        enum Role: String, Decodable, Sendable { case user, assistant, summary }
        let id: String
        let role: Role
        let text: String
        let at: String
        /// The tags of the items an answer cited, and who outside eido was sent any for it.
        var sources: [String]?
        var readBy: AskReader?
        var alsoAsked: [AskReader]?
    }
}
