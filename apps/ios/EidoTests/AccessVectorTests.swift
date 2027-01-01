import Foundation
import Testing

@testable import Eido

/// The access rules in Swift against what the shared code comes to (`access-rules-vectors.json`,
/// written by `apps/web/lib/access/vectors.test.ts`).
struct AccessVectorTests {
    private final class BundleMarker {}

    private let file: JSONValue

    private init() throws {
        let url = try #require(Bundle(for: BundleMarker.self).url(forResource: "access-rules-vectors", withExtension: "json"))
        file = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: url))
    }

    private func cases(_ name: String) throws -> [JSONValue] { try #require(file[name]?.items) }

    private func books() throws -> [AccessBook] {
        try cases("rules").map { try #require(AccessBook($0), "rules this app cannot read") }
    }

    private static func level(_ json: JSONValue) throws -> AccessLevel {
        AccessLevel(
            see: try #require(json["see"]?.whole),
            hide: Set(try #require(json["hide"]?.strings).compactMap(AccessHide.init(rawValue:))),
            act: try #require(json["act"]?.whole))
    }

    @Test("the main dial gives what the published one gives, and there is no newer one")
    func dial() throws {
        let t = try Self()
        let editions = try t.cases("editions")
        #expect(AccessDial.latest == editions.count)
        for (index, edition) in editions.enumerated() {
            let stops = try #require(edition.items)
            let own = try #require(AccessDial.edition(index + 1))
            #expect(own.map(\.name) == stops.compactMap { $0["name"]?.string })
            #expect(own.map(\.says) == stops.compactMap { $0["says"]?.string })
            for (dial, stop) in stops.enumerated() {
                let book = AccessBook(edition: index + 1, dial: dial, groups: [], lines: [])
                for party in AccessParty.known where !party.isOnMac {
                    for area in AccessArea.allCases {
                        let row = stop["parties"]?[party.id]?[area.rawValue]
                        let published: AccessLevel = try row.map { try Self.level($0) } ?? AccessLevel.nothing
                        #expect(AccessDial.start(book, area, party.id) == published, "\(dial) \(party.id) \(area)")
                    }
                }
            }
        }
    }

    @Test("what each party can be let do, and the limits said of it, are the shared ones")
    func most() throws {
        let t = try Self()
        for one in try t.cases("most") {
            let party = try #require(one["party"]?.string)
            let area = try #require(one["area"]?.string.flatMap(AccessArea.init(rawValue:)))
            #expect(AccessKinds.mostAct(party, area) == one["act"]?.whole, "\(party) \(area)")
            #expect(AccessWords.limits(party, area) ?? "" == one["tip"]?.string, "\(party) \(area)")
        }
    }

    @Test("what the owner could switch off before there were rules has the shared words")
    func tools() throws {
        for one in try Self().cases("tools") {
            #expect(AccessLeftovers.tool(try #require(one["name"]?.string)) == one["words"]?.string)
        }
        #expect(AccessLeftovers.tool("look_far_away") == "look far away")
    }

    @Test("every rule decides, names itself and reads as the shared code has it")
    func levels() throws {
        let t = try Self()
        let books = try t.books()
        for one in try t.cases("levels") {
            let book = books[try #require(one["rules"]?.whole)]
            let pair = AccessPair(thing: try #require(one["thing"]?.string), party: try #require(one["party"]?.string))
            let area = try #require(one["area"]?.string.flatMap(AccessArea.init(rawValue:)))
            let found = book.decision(pair, in: area)
            let what: Comment = "\(pair) \(area) of rules \(one["rules"]?.whole ?? -1)"
            let level = try Self.level(one)
            #expect(found.level == level, what)
            #expect([found.readFrom, found.actFrom] == [one["readFrom"]?.string, one["actFrom"]?.string], what)
            #expect(book.actLimit(pair, in: area) == one["mostAct"]?.whole, what)
            let limit = book.readLimit(pair, in: area)
            #expect(limit?.see == one["mostSee"]?.whole, what)
            #expect(limit.map { AccessHide.ordered($0.hide).map(\.rawValue) } == one["leastHide"]?.strings, what)
            #expect(book.name(pair.thing) == one["name"]?.string, what)
            #expect(book.sentence(pair, in: area).map(\.text).joined() == one["sentence"]?.string, what)
            #expect(book.guess(pair, in: area) ?? "" == one["guess"]?.string, what)
        }
    }

    /// Makes the change that a case says was made, on the phone's side.
    private func made(_ does: String, in book: AccessBook) throws -> AccessBook? {
        let words = does.split(separator: " ").map(String.init)
        guard let first = words.first, ["see", "act", "follow", "stop"].contains(first), let start = does.firstIndex(of: "{")
        else { return nil }
        let at = try JSONDecoder().decode([String: String].self, from: Data(does[start...].utf8))
        let area = try #require(at["area"].flatMap(AccessArea.init(rawValue:)))
        let pair = AccessPair(thing: try #require(at["thing"]), party: try #require(at["party"]))
        switch first {
        case "see":
            let kinds = words[2].hasPrefix("{") ? [] : words[2].split(separator: ",").compactMap { AccessHide(rawValue: String($0)) }
            return book.reading(try #require(Int(words[1])), hiding: Set(kinds), for: pair, in: area)
        case "act": return book.acting(try #require(Int(words[1])), for: pair, in: area)
        case "follow": return book.without(pair)
        default: return book.stopping(pair, carried: false)
        }
    }

    @Test("a change is made, told line by line and signed exactly as the shared code has it")
    func changes() throws {
        let t = try Self()
        let books = try t.books()
        for (index, one) in try t.cases("changes").enumerated() {
            let book = books[try #require(one["rules"]?.whole)]
            let does = try #require(one["does"]?.string)
            let what: Comment = "change \(index): \(does)"
            var members = try #require(one["to"]?.members)
            members["groups"] = one["groups"] ?? book.json["groups"]
            let next = try #require(AccessBook(.object(members)), what)
            if let made = try t.made(does, in: book) { #expect(made == next, what) }

            let comparison = AccessComparison(from: book, to: next)
            #expect(comparison.opens == one["opens"]?.bool, what)
            let rows = AccessRows.of(comparison.changes, from: book, to: next).map {
                [$0.pair.party, $0.pair.thing, $0.name, $0.text, $0.isWider ? "wider" : ""]
            }
            let shared = try #require(one["rows"]?.items).map { row in
                [
                    row["party"]?.string, row["thing"]?.string, row["name"]?.string, row["text"]?.string,
                    row["wider"]?.bool == true ? "wider" : "",
                ].compactMap { $0 }
            }
            #expect(rows == shared, what)
            #expect(book.gone(in: next) == one["gone"]?.strings, what)
        }
    }

    @Test("the newest defaults offer, and give, what the shared code offers and gives")
    func offers() throws {
        let t = try Self()
        let books = try t.books()
        for one in try t.cases("offers") {
            let book = books[try #require(one["rules"]?.whole)]
            let isChosen = try #require(one["chosen"]?.bool)
            let found = book.offers(isChosen: isChosen).map { [$0.id, $0.row.name, $0.row.text, $0.isClosed ? "closed" : ""] }
            let shared = try #require(one["offers"]?.items).map { offer in
                [
                    offer["id"]?.string, offer["name"]?.string, offer["text"]?.string,
                    offer["closed"]?.bool == true ? "closed" : "",
                ].compactMap { $0 }
            }
            #expect(found == shared)
            let picked = Set(try #require(one["picked"]?.strings))
            #expect(book.taking(picked, isChosen: isChosen).json == one["taken"])
        }
    }

    @Test("rules that hold anything this version does not know are not read at all", arguments: [
        #"{"edition":3,"dial":0,"groups":[],"lines":[]}"#, #"{"edition":1,"dial":6,"groups":[],"lines":[]}"#,
        #"{"edition":1,"dial":0,"groups":[],"lines":[],"until":"noon"}"#,
        #"{"edition":1,"dial":0,"groups":[],"lines":[{"party":"claude","thing":"area:photos","act":1}]}"#,
        #"{"edition":1,"dial":0,"groups":[],"lines":[{"party":"claude","thing":"area:email","see":5,"hide":["faces"]}]}"#,
        #"{"edition":1,"dial":0,"groups":[],"lines":[{"party":"openai","thing":"area:email","see":25,"hide":[],"when":"later"}]}"#,
        #"{"edition":1,"dial":0,"groups":[{"id":"a","kind":"herd","name":"A","match":[],"about":"","areas":[]}],"lines":[]}"#,
        #"{"edition":1,"dial":0,"groups":[{"id":"a","kind":"topic","name":"A","match":[],"about":"","areas":["photos"]}],"lines":[]}"#,
    ])
    func unknown(_ text: String) throws {
        #expect(AccessBook(try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))) == nil)
    }
}
