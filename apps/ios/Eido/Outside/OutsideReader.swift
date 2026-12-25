import Foundation

/// An AI outside eido that gets something as the owner's settings on the Mac are now
/// (`GateOutsideReader`).
struct OutsideReader: Decodable, Equatable, Identifiable, Sendable {
    /// The most any item of one area gives, on the scale of the owner's rules: 1 to 100.
    struct Share: Decodable, Equatable, Sendable {
        let area: String
        let see: Int
    }

    let party: String
    let name: String
    /// eido may ask it about a question typed here, and sends it that question.
    let asked: Bool
    let reads: [Share]

    var id: String { party }
}

/// `GateOutsideReaders`.
struct OutsideReaders: Decodable, Equatable, Sendable {
    let readers: [OutsideReader]
}

/// One thing an outside AI gets: its name, its picture, and how much of it.
struct OutsideGift: Equatable, Identifiable, Sendable {
    let title: String
    let symbol: String
    let amount: String
    /// 1 to 5: that something is there, who and when, what about, a summary, every word.
    let level: Int

    var id: String { title }

    static let levels = 5

    /// All that `reader` gets. The question comes first.
    static func all(of reader: OutsideReader) -> [OutsideGift] {
        let question = OutsideGift(
            title: "The question you type", symbol: "text.bubble", amount: "Every word", level: levels)
        return (reader.asked ? [question] : []) + reader.reads.map { OutsideGift($0) }
    }

    private init(_ share: OutsideReader.Share) {
        let look: (title: String, symbol: String)
        switch share.area {
        case "email": look = ("Email", "envelope")
        case "texts": look = ("Texts", "message")
        case "money": look = ("Money", "banknote")
        case "docs": look = ("Documents", "doc.text")
        case "calendar": look = ("Calendar", "calendar")
        case "todos": look = ("To-dos", "checklist")
        // An area this app does not know yet is still named.
        default: look = (share.area.capitalized, "square.dashed")
        }
        // Where the scale changes, as the gate reads it (`seeZone`).
        let much: (amount: String, level: Int)
        switch share.see {
        case ...10: much = ("Only that something is there", 1)
        case ...20: much = ("Who and when", 2)
        case ...29: much = ("Who, when and what about", 3)
        case ...95: much = ("A summary", 4)
        default: much = ("Every word", 5)
        }
        self.init(title: look.title, symbol: look.symbol, amount: much.amount, level: much.level)
    }

    private init(title: String, symbol: String, amount: String, level: Int) {
        self.title = title
        self.symbol = symbol
        self.amount = amount
        self.level = level
    }

    /// "Email: a summary. Calendar: every word."
    static func words(_ gifts: [OutsideGift]) -> String {
        gifts.map { "\($0.title): \($0.amount.prefix(1).lowercased())\($0.amount.dropFirst())." }.joined(separator: " ")
    }
}
