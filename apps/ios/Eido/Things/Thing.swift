import Foundation

/// Every feature of eido that opens as a card in the chat. The names, groups, order and titles are
/// the web app's, so a link or a phrase means the same on both.
enum ThingKind: String, CaseIterable, Sendable {
    case day, waiting, bills, replies
    case documents, document, money, done, chats
    case access, clean, names, connections, routines
    case you, memories, devices, pocket, look, setup, update, health, recovery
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
              phrases: ["my day", "today", "what's today", "what's on today", "how's my day", "show my day",
                        "what does my day look like"],
              words: "today brief calendar schedule events morning", opensFull: true),
        Thing(kind: .waiting, title: "Waiting for you", group: .now, symbol: "tray",
              phrases: ["what's waiting", "what's waiting for me", "what needs me", "what needs my approval", "approvals",
                        "my approvals", "queue", "my queue", "show the queue", "open the queue"],
              words: "queue approvals approve pending needs"),
        Thing(kind: .bills, title: "Bills and dates", group: .now, symbol: "dollarsign.circle",
              phrases: ["bills", "my bills", "show my bills", "bills and dates", "what's due", "what do i owe", "ledger",
                        "my ledger"],
              words: "ledger due obligations pay owe deadlines"),
        Thing(kind: .replies, title: "Replies you owe", group: .now, symbol: "arrowshape.turn.up.left",
              phrases: ["replies", "my replies", "replies i owe", "who do i owe a reply", "who is waiting for a reply",
                        "who needs a reply"],
              words: "respond answer owed mail email texts write"),
        Thing(kind: .documents, title: "Documents", group: .find, symbol: "doc.text",
              phrases: ["documents", "my documents", "show my documents", "files", "my files"],
              words: "files search upload lease", opensFull: true),
        Thing(kind: .money, title: "Money", group: .find, symbol: "banknote",
              phrases: ["money", "my money", "transactions", "my transactions", "show my transactions"],
              words: "transactions bank spending", opensFull: true),
        Thing(kind: .done, title: "What eido did", group: .find, symbol: "clock.arrow.circlepath",
              phrases: ["what did you do", "what have you done", "what eido did", "activity", "my activity", "history",
                        "my history"],
              words: "activity log undo history audit", opensFull: true),
        Thing(kind: .chats, title: "Past chats", group: .find, symbol: "bubble.left.and.bubble.right",
              phrases: ["past chats", "my past chats", "my chats", "my conversations", "search conversations",
                        "search past chats"],
              words: "conversations threads search questions", opensFull: true),
        Thing(kind: .access, title: "Who gets what", group: .change, symbol: "person.badge.key",
              phrases: ["who gets what", "access", "my access rules", "permissions", "my permissions",
                        "what can claude see", "claude access"],
              words: "access permissions rules claude privacy dial", opensFull: true),
        Thing(kind: .clean, title: "Clean a text", group: .change, symbol: "eraser",
              phrases: ["clean a text", "clean this", "clean text", "clean before i share"],
              words: "redact hide share private cleaner", opensFull: true),
        Thing(kind: .names, title: "Hidden names", group: .change, symbol: "eye.slash",
              phrases: ["my hidden names", "who is hidden", "real names", "stand-ins", "my stand-ins"],
              words: "people person company always show hide claude start over", opensFull: true),
        Thing(kind: .connections, title: "Connections", group: .change, symbol: "point.3.connected.trianglepath.dotted",
              phrases: ["connections", "my connections", "connectors", "my connectors", "show my connections"],
              words: "connectors gmail calendar things bank sync sign in", opensFull: true),
        Thing(kind: .routines, title: "Routines", group: .change, symbol: "repeat",
              phrases: ["routines", "my routines", "show my routines", "new routine", "schedules", "my schedules",
                        "what do you do by yourself", "what does eido do by itself"],
              words: "schedule repeat every day week month again automatic", opensFull: true),
        Thing(kind: .you, title: "You and your accounts", group: .settings, symbol: "person",
              phrases: ["profile", "my profile", "my accounts"],
              words: "profile name sign-off time zone business outside ai privacy who sees"),
        Thing(kind: .memories, title: "What eido remembers", group: .settings, symbol: "lightbulb",
              phrases: ["what eido remembers", "memories", "my memories", "show my memories", "what do you remember",
                        "what do you remember about me", "what do you know about me"],
              words: "memory remember forget preferences know about likes", opensFull: true),
        Thing(kind: .devices, title: "Passkeys and devices", group: .settings, symbol: "iphone",
              phrases: ["devices", "my devices", "passkeys", "my passkeys", "add my phone"],
              words: "enroll phone revoke code"),
        // Only here: the web app is on the Mac itself, or needs it.
        Thing(kind: .pocket, title: "Copy on this iPhone", group: .settings, symbol: "square.and.arrow.down.on.square",
              phrases: ["copy on this iphone", "my copy", "offline", "when my mac is away", "what i wrote away from the mac"],
              words: "offline away copy sealed search mac outbox drafts unsent"),
        // The web's card also lists keyboard shortcuts, which an iPhone has none of.
        Thing(kind: .look, title: "Look and alerts", group: .settings, symbol: "paintpalette",
              phrases: ["settings", "my settings", "notifications", "my notifications", "alerts", "my alerts",
                        "theme", "my theme"],
              words: "theme dark light notifications settings"),
        Thing(kind: .setup, title: "Set up eido", group: .settings, symbol: "checklist",
              phrases: ["set up eido", "set up", "setup", "finish setup", "what's left to set up"],
              words: "guide steps start features turn on", opensFull: true),
        Thing(kind: .update, title: "Update eido", group: .settings, symbol: "arrow.down.circle",
              phrases: ["update eido", "update", "updates", "is there an update", "what's new"],
              words: "new version install upgrade", opensFull: true),
        Thing(kind: .health, title: "Is eido healthy", group: .settings, symbol: "waveform.path.ecg",
              phrases: ["is eido healthy", "status", "health", "is everything working"],
              words: "status backups restart version start stop doctor problems record"),
        Thing(kind: .recovery, title: "Recovery", group: .settings, symbol: "lifepreserver",
              phrases: ["recovery", "my recovery", "recovery key", "my recovery key"],
              words: "lost passkey key cancel"),
    ]

    static func of(_ kind: ThingKind) -> Thing? { all.first { $0.kind == kind } }

    /// The thing a whole message names, or nil when it is a question for the model.
    static func matching(_ message: String) -> Thing? {
        let said = plain(message)
        guard !said.isEmpty else { return nil }
        return all.first { thing in plain(thing.title) == said || thing.phrases.contains { plain($0) == said } }
    }

    /// The things the Everything list shows for `query`, in order: every word has to be in the title,
    /// a phrase or the words. An empty query shows all.
    static func search(_ query: String) -> [Thing] {
        let words = plain(query).split(separator: " ")
        guard !words.isEmpty else { return all }
        return all.filter { thing in
            let text = plain(([thing.title] + thing.phrases + [thing.words]).joined(separator: " "))
            return words.allSatisfy { text.contains($0) }
        }
    }

    /// A message as phrases are compared: case, punctuation, courtesy and eido's name do not count.
    private static func plain(_ text: String) -> String {
        let letters = text.lowercased().filter { $0 != "'" && $0 != "\u{2019}" }
        var words = letters.split { !$0.isLetter && !$0.isNumber }
        if words.count > 1, let last = words.last, last == "please" || last == "eido" { words.removeLast() }
        return words.joined(separator: " ")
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
