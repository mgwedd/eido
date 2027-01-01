import Foundation

/// A part of the owner's life that eido holds. To-dos include Apple Reminders.
enum AccessArea: String, CaseIterable, Sendable {
    case email, texts, money, docs, calendar, todos, memories

    /// The area as a rule names it.
    var thing: String { "area:\(rawValue)" }
}

/// What can be hidden from a reader, most harmful first.
enum AccessHide: String, CaseIterable, Sendable {
    case numbers, sensitive, contact, amounts, people, when

    static func ordered(_ kinds: Set<AccessHide>) -> [AccessHide] { allCases.filter { kinds.contains($0) } }
}

/// When eido may ask an AI model that a rule opens something to, the most private first.
enum AccessWhen: String, CaseIterable, Sendable {
    case fails, first, only

    /// How often the model is asked, seldom first.
    var asked: Int {
        switch self {
        case .fails: 0
        case .first: 1
        case .only: 2
        }
    }
}

/// How much gets through, what is hidden from it, and what may be done: 0 nothing, 1 asks every
/// time, 2 asks when it matters.
struct AccessLevel: Equatable, Sendable {
    var see: Int
    var hide: Set<AccessHide>
    var act: Int
    /// For an AI model that eido can ask. Nil is `fails`.
    var when: AccessWhen?

    private var asked: Int { (when ?? .fails).asked }

    static let nothing = AccessLevel(see: 0, hide: Set(AccessHide.allCases), act: 0)
    static let full = AccessLevel(see: 100, hide: [], act: 2)

    /// Whether this lets through no more to read than `other`.
    func readsNoMore(than other: AccessLevel) -> Bool {
        see == 0 || (see <= other.see && other.hide.isSubset(of: hide) && asked <= other.asked)
    }

    /// The more private of the two in what is read.
    func readingJoined(_ other: AccessLevel) -> AccessLevel {
        AccessLevel(
            see: min(see, other.see), hide: hide.union(other.hide), act: act, when: asked < other.asked ? when : other.when)
    }

    func isSame(as other: AccessLevel) -> Bool {
        see == other.see && act == other.act && (see == 0 || (hide == other.hide && asked == other.asked))
    }
}

/// Someone, a company, a kind of sender or a topic that a rule can be about.
struct AccessGroup: Equatable, Sendable {
    enum Kind: String, Sendable { case person, company, sender, topic }

    let id: String
    let kind: Kind
    let name: String
    let match: [String]
    let about: String
    let areas: [AccessArea]
    /// A person or company whose real name always shows, also where a rule hides people.
    var showName = false
}

/// One rule: what one party gets from one thing. What it leaves out comes from the next wider rule.
struct AccessLine: Equatable, Sendable {
    let party: String
    let thing: String
    var see: Int?
    var hide: [AccessHide]?
    var act: Int?
    var when: AccessWhen?

    var pair: AccessPair { AccessPair(thing: thing, party: party) }
}

/// What a rule is about, and who it is for.
struct AccessPair: Hashable, Sendable {
    let thing: String
    let party: String
}

/// The owner's access rules as the gate keeps them (`GateAccessRules`): the main dial, and the rules
/// that override it. eido on the Mac decides by them. The iPhone draws them and says what a change
/// does before it is signed.
struct AccessBook: Equatable, Sendable {
    var edition: Int
    var dial: Int
    var groups: [AccessGroup]
    var lines: [AccessLine]
    /// Changes to to-dos that still ran from a setting older than these rules have ended.
    var linesOnly = false
}

extension AccessBook {
    /// Nil when anything in the rules is not known to this version. They are then not drawn and not
    /// changed, because what this app left out would be taken away from them.
    init?(_ json: JSONValue) {
        guard let edition = json["edition"]?.whole, let dial = json["dial"]?.whole,
              let groups = json["groups"]?.items?.map({ AccessGroup($0) }), !groups.contains(where: { $0 == nil }),
              let lines = json["lines"]?.items?.map({ AccessLine($0) }), !lines.contains(where: { $0 == nil })
        else { return nil }
        self.init(
            edition: edition, dial: dial, groups: groups.compactMap { $0 }, lines: lines.compactMap { $0 },
            linesOnly: json["linesOnly"]?.bool ?? false)
        guard AccessDial.edition(edition)?.indices.contains(dial) == true, self.json == json else { return nil }
    }

    var json: JSONValue {
        var members: [String: JSONValue] = [
            "edition": JSONValue(whole: edition), "dial": JSONValue(whole: dial), "groups": .array(groups.map(\.json)),
            "lines": .array(lines.map(\.json)),
        ]
        if linesOnly { members["linesOnly"] = true }
        return .object(members)
    }
}

extension AccessGroup {
    init?(_ json: JSONValue) {
        guard let id = json["id"]?.string, let kind = json["kind"]?.string.flatMap(Kind.init(rawValue:)),
              let name = json["name"]?.string, let match = json["match"]?.strings, let about = json["about"]?.string,
              let areas = json["areas"]?.strings
        else { return nil }
        self.init(
            id: id, kind: kind, name: name, match: match, about: about, areas: areas.compactMap(AccessArea.init(rawValue:)),
            showName: json["showName"]?.bool == true)
    }

    var json: JSONValue {
        var members: [String: JSONValue] = [
            "id": .string(id), "kind": .string(kind.rawValue), "name": .string(name),
            "match": .array(match.map { .string($0) }), "about": .string(about),
            "areas": .array(areas.map { .string($0.rawValue) }),
        ]
        if showName { members["showName"] = true }
        return .object(members)
    }
}

extension AccessLine {
    init?(_ json: JSONValue) {
        guard let party = json["party"]?.string, let thing = json["thing"]?.string, AccessThing(thing) != nil else { return nil }
        self.init(
            party: party, thing: thing, see: json["see"]?.whole,
            hide: json["hide"]?.strings?.compactMap(AccessHide.init(rawValue:)), act: json["act"]?.whole,
            when: json["when"]?.string.flatMap(AccessWhen.init(rawValue:)))
    }

    var json: JSONValue {
        var members: [String: JSONValue] = ["party": .string(party), "thing": .string(thing)]
        if let see { members["see"] = JSONValue(whole: see) }
        if let hide { members["hide"] = .array(hide.map { .string($0.rawValue) }) }
        if let act { members["act"] = JSONValue(whole: act) }
        if let when { members["when"] = .string(when.rawValue) }
        return .object(members)
    }
}

extension JSONValue {
    init(whole: Int) { self = .number(Double(whole)) }

    /// A whole number of a size any setting has.
    var whole: Int? {
        guard let number, number == number.rounded(), abs(number) < 1_000_000_000 else { return nil }
        return Int(number)
    }
}

/// Where a rule starts: an area, one item, or a group, in one area or in all of its own.
enum AccessThing: Equatable, Sendable {
    case area(AccessArea)
    case item(AccessArea, String)
    case group(area: AccessArea?, ids: [String])

    /// Nil when it names an area this version does not know.
    init?(_ text: String) {
        let parts = text.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2 else { return nil }
        let rest = parts[1]
        switch parts[0] {
        case "area":
            guard let area = AccessArea(rawValue: rest) else { return nil }
            self = .area(area)
        case "item":
            let sides = rest.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            guard sides.count == 2, let area = AccessArea(rawValue: sides[0]) else { return nil }
            self = .item(area, sides[1])
        case "group":
            let sides = rest.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let ids = (sides.last ?? "").split(separator: "+", omittingEmptySubsequences: false).map(String.init)
            if sides.count == 1 {
                self = .group(area: nil, ids: ids)
            } else {
                guard let area = AccessArea(rawValue: sides[0]) else { return nil }
                self = .group(area: area, ids: ids)
            }
        default: return nil
        }
    }

    /// The thing that is these groups, everywhere or in one area.
    static func text(_ ids: [String], in area: AccessArea? = nil) -> String {
        "group:" + (area.map { "\($0.rawValue)/" } ?? "") + ids.joined(separator: "+")
    }
}

/// How far outside the Mac a party is.
enum AccessZone: Sendable { case mac, near, outside }

/// Who receives or changes something.
struct AccessParty: Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let zone: AccessZone
    /// Whether how much it sees can be set. eido itself reads what the owner connected.
    let reads: Bool
    /// An AI model that eido itself asks. It only ever reads, and a rule for it also says when.
    var isModel = false

    var isOnMac: Bool { zone == .mac }

    static let known = [
        AccessParty(id: "eido", name: "eido", zone: .mac, reads: false),
        AccessParty(id: "claude", name: "Claude", zone: .outside, reads: true),
        AccessParty(id: "apple", name: "Apple\u{2019}s model", zone: .near, reads: true, isModel: true),
        AccessParty(id: "lumo", name: "Proton Lumo", zone: .outside, reads: true, isModel: true),
        AccessParty(id: "anthropic", name: "Anthropic", zone: .outside, reads: true, isModel: true),
        AccessParty(id: "openai", name: "OpenAI", zone: .outside, reads: true, isModel: true),
        AccessParty(id: "gemini", name: "Gemini", zone: .outside, reads: true, isModel: true),
    ]

    /// The least an AI model is asked with: who an item is from and when. A count answers nothing.
    static let leastToAsk = 11

    static func isModel(_ id: String) -> Bool { known.contains { $0.id == id && $0.isModel } }

    static func name(_ id: String) -> String { known.first { $0.id == id }?.name ?? ApprovalText.line(id) }

    /// Every party eido knows, then any other that the rules name.
    static func all(in books: AccessBook...) -> [AccessParty] {
        var found = known
        for line in books.flatMap(\.lines) where !found.contains(where: { $0.id == line.party }) {
            found.append(AccessParty(id: line.party, name: ApprovalText.line(line.party), zone: .outside, reads: true))
        }
        return found
    }
}

/// The settings of the main dial, as each edition of eido published them. An edition never changes.
struct AccessDial: Equatable, Sendable {
    let name: String
    let says: String
    /// What each party starts with. One that is not named starts with nothing.
    let parties: [String: [AccessArea: AccessLevel]]

    static let latest = editions.count
    /// Where eido suggests the dial starts.
    static let suggested = 3

    static func edition(_ number: Int) -> [AccessDial]? {
        editions.indices.contains(number - 1) ? editions[number - 1] : nil
    }

    static func start(_ book: AccessBook, _ area: AccessArea, _ party: String) -> AccessLevel {
        if party == "eido" { return .full }
        guard let stops = edition(book.edition), stops.indices.contains(book.dial) else { return .nothing }
        return stops[book.dial].parties[party]?[area] ?? .nothing
    }

    static let editions: [[AccessDial]] = [first, second]

    /// Edition 2 adds one thing: at Relay, Apple's model reads every word, never a sensitive subject.
    private static let second: [AccessDial] = first.enumerated().map { index, stop in
        guard index == first.count - 1 else { return stop }
        // No setting opens memories (ADR 0027).
        let areas = AccessArea.allCases.filter { $0 != .memories }
        let row = Dictionary(uniqueKeysWithValues: areas.map { ($0, level(100, some, 0)) })
        return AccessDial(name: stop.name, says: stop.says, parties: stop.parties.merging(["apple": row]) { $1 })
    }

    private static let most: Set<AccessHide> = [.numbers, .sensitive, .contact, .amounts]
    private static let some: Set<AccessHide> = [.numbers, .sensitive]
    private static let few: Set<AccessHide> = [.numbers]

    private static func level(_ see: Int, _ hide: Set<AccessHide>, _ act: Int) -> AccessLevel {
        AccessLevel(see: see, hide: hide, act: act)
    }

    private static let count = AccessLevel(see: 5, hide: Set(AccessHide.allCases), act: 0)

    private static let first: [AccessDial] = [
        AccessDial(name: "Closed", says: "Only what you open yourself.", parties: [:]),
        AccessDial(name: "Privacy gateway", says: "Almost nothing gets through.", parties: ["claude": [
            .email: count, .texts: .nothing, .money: .nothing, .docs: .nothing, .calendar: count, .todos: level(15, most, 1),
        ]]),
        AccessDial(name: "Guarded", says: "Who, when and what it\u{2019}s about. You approve each change.", parties: ["claude": [
            .email: level(25, most, 1), .texts: count, .money: count, .docs: level(25, most, 0),
            .calendar: level(25, most, 1), .todos: level(100, some, 1),
        ]]),
        AccessDial(name: "Balanced", says: "Short summaries, private details hidden. To-dos change without asking.", parties: ["claude": [
            .email: level(45, most, 1), .texts: level(25, most, 0), .money: level(25, most, 0), .docs: level(45, most, 0),
            .calendar: level(80, some, 1), .todos: level(100, some, 2),
        ]]),
        AccessDial(name: "Open", says: "Most of it. Some changes run without asking.", parties: ["claude": [
            .email: level(80, some, 2), .texts: level(45, most, 0), .money: level(80, some, 0), .docs: level(80, some, 0),
            .calendar: level(100, some, 1), .todos: level(100, some, 2),
        ]]),
        AccessDial(name: "Relay", says: "Every word but passwords, codes and account numbers.", parties: ["claude": [
            .email: level(100, few, 2), .texts: level(100, few, 0), .money: level(100, few, 0), .docs: level(100, few, 0),
            .calendar: level(100, few, 1), .todos: level(100, few, 2),
        ]]),
    ]
}

/// What eido can do in an area at all.
enum AccessKinds {
    static func mostAct(_ party: String, _ area: AccessArea) -> Int {
        if AccessParty.isModel(party) { return 0 }
        return switch (party, area) {
        // No change is made in this area.
        case (_, .memories): 0
        case ("eido", .money): 0
        case ("eido", .texts): 1
        case ("eido", _): 2
        case ("claude", .email), ("claude", .todos): 2
        case (_, .email), (_, .texts), (_, .calendar), (_, .todos): 1
        default: 0
        }
    }

    /// The kinds of sender that may open something: only what the owner did puts one there. Any other
    /// kind can only close, because anyone can put themselves in it.
    static let openingSenders: Set<String> = ["written", "written-business"]
}
