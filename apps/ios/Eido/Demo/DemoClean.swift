import Foundation

/// The demo's made-up Mac for "Clean a text". It knows a handful of invented names and plain
/// patterns, enough to try the card on its example. The real finding is the Mac's and is far better.
enum DemoClean {
    static let example = """
        Can you help me answer this? Harbor Marina wants the $412.80 slip fee by Friday, paid to account 4471 2290. \
        Ada Moreau can meet me there on Thursday at 10 AM. My knee surgery is that week, so I can't lift anything. \
        The marina's number is 555-0142, and the code for the gate is 8841.

        What should I ask them, and what do I still owe if I paid $200 already?
        """

    struct State {
        struct Share {
            let savedAt: Date
            let expiresAt: Date
            /// By number: the kind and the real words.
            let items: [Int: (type: String, value: String)]
        }

        var shares: [String: Share]
        var gone: [String: (savedAt: Date, deletedAt: Date)] = [:]

        init(now: Date) {
            let day: TimeInterval = 86_400
            shares = [
                "KRT": Share(
                    savedAt: now.addingTimeInterval(-3 * day), expiresAt: now.addingTimeInterval(4 * day),
                    items: [1: ("Person", "Kai Mercer"), 2: ("Date", "Sunday at 7 PM"), 3: ("Amount", "$60")]),
            ]
        }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("POST", "/api/core/clean/names") { return names(in: request.body["text"]?.string ?? "") }
        if request.matches("POST", "/api/gate/clean/find") { return find(request.body, world.clean) }
        if request.matches("POST", "/api/gate/clean/save") { return save(request.body, &world) }
        if request.matches("GET", "/api/gate/clean/saved") { return list(world.clean) }
        if request.matches("POST", "/api/gate/clean/delete") {
            guard let letters = request.body["letters"]?.string else { return .refuse(400, "invalid_request") }
            // One that is gone already is no error, as on the Mac.
            if let share = world.clean.shares.removeValue(forKey: letters) {
                world.clean.gone[letters] = (share.savedAt, world.now)
            }
            return list(world.clean)
        }
        if request.matches("POST", "/api/gate/clean/restore") { return restore(request.body, world.clean) }
        return nil
    }

    // MARK: Finding

    private static let people: [(type: String, value: String)] = [
        ("Person", "Ada Moreau"), ("Person", "Kai Mercer"), ("Company", "Harbor Marina"), ("Company", "Gale Mutual"),
    ]

    private static func names(in text: String) -> DemoReply {
        let seen = people.filter { text.contains($0.value) }
        let names = seen.map { JSONValue.object(["type": .string($0.type), "value": .string($0.value)]) }
        // Only of its own example does the demo know that it saw every name.
        return .ok(["names": .array(names), "complete": .bool(text == example)])
    }

    private struct Rule {
        let kind: String
        let type: String
        let pattern: String
    }

    private static let week = "(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day"
    private static let rules: [Rule] = [
        Rule(kind: "contact", type: "Link", pattern: #"https?://\S+"#),
        Rule(kind: "contact", type: "Email", pattern: #"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"#),
        Rule(kind: "numbers", type: "Account", pattern: #"\b\d{4} \d{4}\b|\b\d{6,}\b"#),
        Rule(kind: "contact", type: "Phone", pattern: #"\b(?:\d{3}-)?\d{3}-\d{4}\b"#),
        Rule(kind: "amounts", type: "Amount", pattern: #"\$\d[\d,]*(?:\.\d{2})?"#),
        Rule(kind: "when", type: "Date", pattern: "\\b\(week)(?: at \\d{1,2}(?::\\d\\d)? (?:AM|PM))?\\b"),
    ]
    private static let order = ["numbers", "sensitive", "contact", "amounts", "people", "when"]

    private struct Hit {
        let kind: String
        let type: String
        let value: String
        let range: NSRange
    }

    private static func ranges(_ pattern: String, in text: String, group: Int = 0) -> [NSRange] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return [] }
        return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).map { $0.range(at: group) }
    }

    private static func hits(in text: String, names: [JSONValue], words: [String]) -> [Hit] {
        let whole = text as NSString
        var hits: [Hit] = []
        func add(_ kind: String, _ type: String, _ found: [NSRange], value: String? = nil) {
            for range in found where !hits.contains(where: { NSIntersectionRange($0.range, range).length > 0 }) {
                hits.append(Hit(kind: kind, type: type, value: value ?? whole.substring(with: range), range: range))
            }
        }
        add("secret", "Detail", ranges(#"\b(?:password|passcode|code)\b[^.\n]{0,24}? is ([^\s.,]+)"#, in: text, group: 1))
        for word in words.sorted(by: { $0.count > $1.count }) {
            add("own", "Detail", ranges(NSRegularExpression.escapedPattern(for: word), in: text), value: word)
        }
        for name in names {
            guard let type = name["type"]?.string, let value = name["value"]?.string else { continue }
            add("people", type, ranges(NSRegularExpression.escapedPattern(for: value), in: text), value: value)
        }
        for rule in rules { add(rule.kind, rule.type, ranges(rule.pattern, in: text)) }
        // A private sentence may hold any of the others, so it is not kept from overlapping them.
        for range in ranges(#"[^\s.!?][^.!?\n]*\b(?:surgery|diagnosis|therapy|divorce|lawsuit)\b[^.!?\n]*[.!?]?"#, in: text) {
            hits.append(Hit(kind: "sensitive", type: "Private sentence", value: whole.substring(with: range), range: range))
        }
        return hits.sorted { $0.range.location < $1.range.location }
    }

    private static let spare = ["WXV", "MPD", "ZHC", "BNG", "TQJ", "FSK", "RDW", "CVH", "GKZ", "NXB"]

    private static func find(_ body: JSONValue, _ state: State) -> DemoReply {
        let text = body["text"]?.string ?? ""
        let taken = Set(state.shares.keys).union(state.gone.keys)
        let letters = body["letters"]?.string ?? spare.first { !taken.contains($0) } ?? "WXV"
        var numbers: [String: Int] = [:]
        for item in body["numbered"]?.items ?? [] {
            guard let number = item["n"]?.number, let type = item["type"]?.string, let value = item["value"]?.string
            else { continue }
            numbers["\(type)|\(value)"] = Int(number)
        }
        var groups: [(hit: Hit, spans: [NSRange])] = []
        for hit in hits(in: text, names: body["names"]?.items ?? [], words: body["words"]?.strings ?? []) {
            let same = groups.firstIndex { $0.hit.kind != "secret" && $0.hit.type == hit.type && $0.hit.value == hit.value }
            if let same { groups[same].spans.append(hit.range) } else { groups.append((hit, [hit.range])) }
        }
        var seen: [String: Int] = [:]
        let details = groups.map { group -> JSONValue in
            let hit = group.hit
            let spans = group.spans.map { range -> JSONValue in
                ["from": .number(Double(range.location)), "to": .number(Double(range.location + range.length))]
            }
            guard hit.kind != "secret" else {
                return ["n": 0, "kind": "secret", "type": "Detail", "value": "", "spans": .array(spans), "at": 0]
            }
            let key = "\(hit.type)|\(hit.value)"
            let number = numbers[key] ?? (numbers.values.max() ?? 0) + 1
            numbers[key] = number
            // Each kind has a hundred of the dial, and its details go one after the other in it.
            var at = 0
            if let place = order.firstIndex(of: hit.kind) {
                seen[hit.kind, default: 0] += 1
                let all = groups.filter { $0.hit.kind == hit.kind }.count
                at = place * 100 + 100 * (seen[hit.kind] ?? 1) / all
            }
            return [
                "n": .number(Double(number)), "kind": .string(hit.kind), "type": .string(hit.type),
                "value": .string(hit.value), "spans": .array(spans), "at": .number(Double(at)),
            ]
        }
        return .ok(["letters": .string(letters), "details": .array(details)])
    }

    // MARK: The way back

    private static func items(_ value: JSONValue?) -> [Int: (type: String, value: String)] {
        var items: [Int: (type: String, value: String)] = [:]
        for item in value?.items ?? [] {
            guard let number = item["n"]?.number, let type = item["type"]?.string, let real = item["value"]?.string
            else { continue }
            items[Int(number)] = (type, real)
        }
        return items
    }

    private static func save(_ body: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard let letters = body["letters"]?.string, let days = body["days"]?.number else { return .refuse(400, "invalid_request") }
        guard world.clean.gone[letters] == nil else { return .refuse(409, "clean_letters_taken") }
        guard world.clean.shares[letters] != nil || world.clean.shares.count < 100 else { return .refuse(409, "clean_full") }
        var held = world.clean.shares[letters]?.items ?? [:]
        held.merge(items(body["items"])) { _, last in last }
        world.clean.shares[letters] = State.Share(
            savedAt: world.now, expiresAt: world.now.addingTimeInterval(days * 86_400), items: held)
        return list(world.clean)
    }

    private static func preview(_ items: [Int: (type: String, value: String)]) -> [JSONValue] {
        items.sorted { $0.key < $1.key }.filter { $0.value.type != "Private sentence" }.prefix(3)
            .map { .string(String($0.value.value.prefix(80))) }
    }

    private static func list(_ state: State) -> DemoReply {
        .ok(["shares": .array(rows(state.shares))])
    }

    private static func rows(_ shares: [String: State.Share]) -> [JSONValue] {
        shares.sorted { $0.value.savedAt > $1.value.savedAt }.map { letters, share -> JSONValue in
            [
                "letters": .string(letters), "savedAt": demoStamp(share.savedAt), "expiresAt": demoStamp(share.expiresAt),
                "count": .number(Double(share.items.count)), "preview": .array(preview(share.items)),
            ]
        }
    }

    private struct StandIn {
        let range: NSRange
        let type: String
        let letters: String?
        let number: Int
    }

    private static func restore(_ body: JSONValue, _ state: State) -> DemoReply {
        let text = body["text"]?.string ?? ""
        let whole = text as NSString
        var known = state.shares.mapValues(\.items)
        if let open = body["open"], let letters = open["letters"]?.string {
            known[letters, default: [:]].merge(items(open["items"])) { _, last in last }
        }
        guard let regex = try? NSRegularExpression(pattern: #"\[([A-Za-z ]+?) ([A-Z]{3})?(\d{1,4})\]"#)
        else { return .refuse(500, "internal") }
        let tokens = regex.matches(in: text, range: NSRange(location: 0, length: whole.length)).map { match -> StandIn in
            let letters = match.range(at: 2)
            return StandIn(
                range: match.range, type: whole.substring(with: match.range(at: 1)),
                letters: letters.location == NSNotFound ? nil : whole.substring(with: letters),
                number: Int(whole.substring(with: match.range(at: 3))) ?? 0)
        }
        // The answer belongs to one text: the picked one, the open one, or the one it names most.
        // Another text's details wait for the owner's word.
        var named: [String: Int] = [:]
        for token in tokens {
            if let letters = token.letters, known[letters]?[token.number] != nil { named[letters, default: 0] += 1 }
        }
        let picked = body["picked"]?.string
        var own = picked ?? named.max { $0.value < $1.value }?.key
        if picked == nil, let open = body["open"]?["letters"]?.string, named[open] != nil { own = open }
        var allowed = Set(body["also"]?.strings ?? [])
        if let own { allowed.insert(own) }
        var pieces: [JSONValue] = []
        var back: [String: Set<Int>] = [:]
        var gone: Set<String> = []
        var at = 0
        func say(_ kind: String, _ raw: String, _ shown: String, _ more: [String: JSONValue] = [:]) {
            var piece: [String: JSONValue] = ["kind": .string(kind), "raw": .string(raw), "text": .string(shown)]
            piece.merge(more) { _, last in last }
            pieces.append(.object(piece))
        }
        for token in tokens {
            if token.range.location > at {
                let before = whole.substring(with: NSRange(location: at, length: token.range.location - at))
                say("text", before, before)
            }
            at = token.range.location + token.range.length
            let raw = whole.substring(with: token.range)
            guard let letters = token.letters ?? picked else {
                say("left", raw, raw, ["why": "unknown"])
                continue
            }
            if state.gone[letters] != nil, known[letters] == nil {
                gone.insert(letters)
                say("left", raw, raw, ["why": "gone"])
            } else if let item = known[letters]?[token.number] {
                if !allowed.contains(letters) {
                    say("left", raw, raw, ["why": "other"])
                } else if item.type == token.type {
                    back[letters, default: []].insert(token.number)
                    say("back", raw, item.value)
                } else {
                    say("ask", raw, item.value, ["standIn": .string("[\(item.type) \(letters)\(token.number)]")])
                }
            } else {
                say("left", raw, raw, ["why": "unknown"])
            }
        }
        if at < whole.length { say("text", whole.substring(from: at), whole.substring(from: at)) }

        let found = back.map { letters, numbers -> JSONValue in
            var text: [String: JSONValue] = [
                "letters": .string(letters), "back": .number(Double(numbers.count)),
                "preview": .array(preview(known[letters] ?? [:])),
            ]
            if let share = state.shares[letters] { text["savedAt"] = demoStamp(share.savedAt) }
            return .object(text)
        }
        let deleted = gone.compactMap { letters -> JSONValue? in
            state.gone[letters].map { dates -> JSONValue in
                [
                    "letters": .string(letters), "savedAt": demoStamp(dates.savedAt),
                    "deletedAt": demoStamp(dates.deletedAt),
                ]
            }
        }
        var unused: [JSONValue] = []
        if let own, let table = known[own] {
            for (number, item) in table.sorted(by: { $0.key < $1.key }) where back[own]?.contains(number) != true {
                unused.append(.string(item.value))
            }
        }
        let others = state.shares.filter { named[$0.key] != nil && !allowed.contains($0.key) }
        let hasBare = tokens.contains { $0.letters == nil }
        return .ok([
            "pieces": .array(pieces), "found": .array(found), "gone": .array(deleted), "unused": .array(unused),
            "others": .array(rows(others)),
            "pick": .bool(hasBare && named.isEmpty && gone.isEmpty && picked == nil),
        ])
    }
}
