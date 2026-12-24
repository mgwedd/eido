import Foundation

/// Every feature of eido that opens as a card in the chat. The names, groups, order and titles are
/// the web app's, so a link or a phrase means the same on both.
enum ThingKind: String, CaseIterable, Sendable {
    case day, waiting, bills, replies
    case documents, document, money, done, chats
    case clean, connections
    case you, devices, look, setup, update, health, recovery
}

enum ThingGroup: String, CaseIterable, Sendable {
    case now = "Now"
    case find = "Look up"
    case change = "Change"
    case settings = "Settings"
}

/// One row of the Everything list, and how a typed phrase finds it.
struct Thing: Identifiable, Sendable {
    let kind: ThingKind
    let title: String
    let group: ThingGroup
    let symbol: String
    /// Typed whole, in any case, these open the card at once, with no question to the model.
    let phrases: [String]
    /// More words the search in Everything matches.
    let words: String
    /// The card can also open over the chat, at full size.
    var opensFull = false

    var id: ThingKind { kind }

    static let all: [Thing] = [
        Thing(kind: .day, title: "My day", group: .now, symbol: "sun.max",
              phrases: ["my day", "today", "what's today", "what's on today", "what's my day", "my schedule"],
              words: "calendar schedule events morning brief", opensFull: true),
        Thing(kind: .waiting, title: "Waiting for you", group: .now, symbol: "tray",
              phrases: ["what's waiting", "waiting", "waiting for me", "what needs me", "approvals", "queue"],
              words: "approve approvals queue pending needs"),
        Thing(kind: .bills, title: "Bills and dates", group: .now, symbol: "dollarsign.circle",
              phrases: ["bills", "my bills", "what's due", "due soon", "bills and dates"],
              words: "due pay owe obligations deadline"),
        Thing(kind: .replies, title: "Replies you owe", group: .now, symbol: "arrowshape.turn.up.left",
              phrases: ["replies", "who do i owe a reply", "replies i owe"],
              words: "answer respond mail"),
        Thing(kind: .documents, title: "Documents", group: .find, symbol: "doc.text",
              phrases: ["documents", "my documents", "files", "my files"],
              words: "files search pdf collections"),
        Thing(kind: .money, title: "Money", group: .find, symbol: "banknote",
              phrases: ["money", "transactions", "my transactions", "spending"],
              words: "transactions bank spending"),
        Thing(kind: .done, title: "What eido did", group: .find, symbol: "clock.arrow.circlepath",
              phrases: ["what eido did", "activity", "history", "what did eido do", "what did you do"],
              words: "activity log undo history blocked failed", opensFull: true),
        Thing(kind: .chats, title: "Past chats", group: .find, symbol: "bubble.left.and.bubble.right",
              phrases: ["past chats", "my chats", "old chats"],
              words: "conversations search threads"),
        Thing(kind: .clean, title: "Clean a text", group: .change, symbol: "eraser",
              phrases: ["clean a text", "clean this", "clean text", "clean before i share"],
              words: "redact hide share private cleaner", opensFull: true),
        Thing(kind: .connections, title: "Connections", group: .change, symbol: "point.3.connected.trianglepath.dotted",
              phrases: ["connections", "connectors", "my connections"],
              words: "gmail drive things calendar proton messages bank sign in sync", opensFull: true),
        Thing(kind: .you, title: "You and your accounts", group: .settings, symbol: "person",
              phrases: ["you and your accounts", "my accounts", "my profile"],
              words: "name sign-off time zone business profile accounts"),
        Thing(kind: .devices, title: "Passkeys and devices", group: .settings, symbol: "iphone",
              phrases: ["devices", "passkeys", "my devices", "passkeys and devices"],
              words: "phone remove revoke face id"),
        Thing(kind: .look, title: "Look and alerts", group: .settings, symbol: "paintpalette",
              phrases: ["settings", "look", "alerts", "notifications", "look and alerts"],
              words: "theme dark light notifications settings"),
        Thing(kind: .setup, title: "Set up eido", group: .settings, symbol: "checklist",
              phrases: ["set up eido", "set up", "setup", "finish setup", "what's left to set up"],
              words: "guide steps start features turn on", opensFull: true),
        Thing(kind: .update, title: "Update eido", group: .settings, symbol: "arrow.down.circle",
              phrases: ["update eido", "update", "updates", "is there an update", "what's new"],
              words: "new version install upgrade", opensFull: true),
        Thing(kind: .health, title: "Is eido healthy", group: .settings, symbol: "waveform.path.ecg",
              phrases: ["health", "status", "is eido healthy", "is eido ok"],
              words: "status doctor problems backup record running"),
        Thing(kind: .recovery, title: "Recovery", group: .settings, symbol: "lifepreserver",
              phrases: ["recovery", "recovery key"],
              words: "recovery key lost cancel"),
    ]

    static func of(_ kind: ThingKind) -> Thing? { all.first { $0.kind == kind } }

    /// The thing a whole message names, or nil when it is a question for the model.
    static func matching(_ message: String) -> Thing? {
        let said = plain(message)
        guard !said.isEmpty else { return nil }
        return all.first { $0.phrases.contains(said) || plain($0.title) == said }
    }

    /// The things the Everything list shows for `query`, in order. An empty query shows all.
    static func search(_ query: String) -> [Thing] {
        let words = plain(query).split(separator: " ")
        guard !words.isEmpty else { return all }
        return all.filter { thing in
            let text = plain("\(thing.title) \(thing.words) \(thing.phrases.joined(separator: " "))").split(separator: " ")
            return words.allSatisfy { word in text.contains { $0.hasPrefix(word) } }
        }
    }

    /// Lower case, straight apostrophes, single spaces, and no mark at the end.
    private static func plain(_ text: String) -> String {
        text.lowercased()
            .replacingOccurrences(of: "\u{2019}", with: "'")
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
            .trimmingCharacters(in: CharacterSet(charactersIn: "?!. "))
    }
}

/// A thing to open, with what it should show: `waiting` with an `intent`, for example.
struct ThingRef: Hashable, Identifiable, Sendable {
    let kind: ThingKind
    var params: [String: String] = [:]

    var id: Self { self }

    init(_ kind: ThingKind, _ params: [String: String] = [:]) {
        self.kind = kind
        self.params = params
    }
}
