import Foundation

/// What a party gets in one place, and which rule set each half of it: `dial`, or a rule's `thing`.
struct AccessDecision: Equatable, Sendable {
    var level: AccessLevel
    var readFrom: String
    var actFrom: String
}

/// One item or a whole area. Each group is one the item is surely in.
struct AccessPlace: Equatable, Sendable {
    let area: AccessArea
    var groups: [String] = []
    var item: String?
}

/// The two halves of a rule, each compared on its own: what is seen and what may be done.
enum AccessHalf: CaseIterable, Sendable { case see, act }

/// What a change of the rules does in one place.
struct AccessChange: Equatable, Sendable {
    let party: String
    let thing: String
    let area: AccessArea
    var before: AccessDecision
    let after: AccessDecision
    /// It lets more through, or lets the party do more.
    var isWider: Bool
    /// What a rule about this thing itself opens. Empty where the thing only follows a wider rule, which
    /// has a change of its own.
    var opens: Set<AccessHalf> = []
    /// Set when the change is not in a level: the group's real name starts or stops showing whatever
    /// is hidden. That holds in every area, and is told once.
    var name: NameChange?

    enum NameChange: Equatable, Sendable { case shown, hidden }
}

/// eido's own `decide` and `accessChanges` (`packages/schemas/src/access/decide.ts`), for showing the
/// rules and what a change opens. Nothing is let through by this copy: the gate decides, and refuses a
/// change that opens something without a signature. `access-rules-vectors.json` keeps the two in step.
extension AccessBook {
    func decide(_ place: AccessPlace, for party: String) -> AccessDecision {
        AccessPrepared(self, place.area, party).decide(place)
    }

    /// The areas a group does something in. An event, a to-do, a payment or a file names nobody, so
    /// someone is only ever found in email and texts, and a kind of sender that closes in events too.
    static func areas(of group: AccessGroup) -> [AccessArea] {
        if group.kind == .topic { return AccessArea.allCases.filter { group.areas.contains($0) } }
        return AccessArea.allCases.filter { area in
            (group.areas.isEmpty || group.areas.contains(area))
                && (namesSomeone(area) || (area == .calendar && !opens(group)))
        }
    }

    /// The areas whose items say who they are from.
    fileprivate static func namesSomeone(_ area: AccessArea) -> Bool { area == .email || area == .texts }

    static func opens(_ group: AccessGroup) -> Bool {
        group.kind != .sender || group.match.contains { AccessKinds.openingSenders.contains($0) }
    }

    /// The id of an item whichever part of it another id names: each occurrence of a repeating event
    /// has that of the event, which it had before it was made to repeat, with when the occurrence starts.
    fileprivate static func wholeId(_ area: AccessArea, _ id: String) -> String {
        guard area == .calendar, let found = id.prefixMatch(of: #/recurrence:(.+):[0-9]{4}-[0-9]{2}-[0-9]{2}T/#)
        else { return id }
        return String(found.1)
    }

    /// Whether a rule about a group is read in an area at all, where it may only ever close.
    fileprivate static func counts(_ group: AccessGroup, in area: AccessArea) -> Bool {
        group.areas.contains(area) || (group.kind != .topic && group.areas.isEmpty)
    }
}

// MARK: One party in one area

/// A rule as it stands in one area.
private struct DrawnLine {
    let line: AccessLine
    /// Its place among the rules, which settles a tie.
    let order: Int
    var item: String?
    /// The rule names this area itself, rather than counting in every one.
    var isOwn = true
    var topic: String?
    var who: String?
    /// `who` is a kind of sender rather than someone.
    var isKind = false
    /// Only takes access away, whatever it says.
    var closes = false

    var reading: AccessLevel? { line.see.map { AccessLevel(see: $0, hide: Set(line.hide ?? []), act: 0, when: line.when) } }

    /// Whether this is closer than `other`: the same or more in every blank, and more in one.
    func isCloser(than other: DrawnLine) -> Bool {
        if item != nil || other.item != nil { return item != nil && other.item == nil }
        if other.topic != nil, topic != other.topic { return false }
        let isNamed = other.isKind && who != nil && !isKind
        if other.who != nil, who != other.who, !isNamed { return false }
        if topic == other.topic, who == other.who { return isOwn && !other.isOwn }
        return true
    }

    /// Whether every item `other` is about is one this is about too.
    func covers(_ other: DrawnLine) -> Bool {
        (topic == nil || topic == other.topic) && (who == nil || who == other.who) && (item == nil || item == other.item)
    }

    static func all(in book: AccessBook, _ area: AccessArea, _ party: String) -> [DrawnLine] {
        let known = Dictionary(book.groups.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        return book.lines.enumerated().compactMap { (order, line) -> DrawnLine? in
            guard line.party == party, let thing = AccessThing(line.thing) else { return nil }
            var drawn = DrawnLine(line: line, order: order)
            switch thing {
            case .area(let own): return own == area ? drawn : nil
            case .item(let own, let id):
                drawn.item = id
                return own == area ? drawn : nil
            case .group(let own, let ids):
                if let own, own != area { return nil }
                drawn.isOwn = own != nil
                for id in ids {
                    guard let group = known[id], AccessBook.counts(group, in: area) else { return nil }
                    if group.kind == .topic {
                        drawn.topic = group.id
                    } else {
                        drawn.who = group.id
                        drawn.isKind = group.kind == .sender
                        drawn.closes = !AccessBook.opens(group) || !AccessBook.namesSomeone(area)
                    }
                }
                return drawn
            }
        }
    }
}

/// One party's rules in one area, ready to decide many places.
private struct AccessPrepared {
    let start: AccessLevel
    private let area: AccessArea
    /// The rules by which of a place's groups or items they can bear on.
    private var lines: [String: [DrawnLine]] = [:]

    init(_ book: AccessBook, _ area: AccessArea, _ party: String) {
        start = AccessDial.start(book, area, party)
        self.area = area
        for line in DrawnLine.all(in: book, area, party) {
            let key = line.item.map { Self.single($0, in: area) } ?? line.topic ?? line.who ?? ""
            lines[key, default: []].append(line)
        }
    }

    /// One item, or all occurrences of the repeating event it is one of.
    private static func single(_ id: String, in area: AccessArea) -> String {
        "item:\(area.rawValue):\(AccessBook.wholeId(area, id))"
    }

    /// The rules that bear on a place, in the order they stand.
    private func matching(_ place: AccessPlace) -> [DrawnLine] {
        let keys = [""] + place.groups + (place.item.map { [Self.single($0, in: area)] } ?? [])
        let isIn = { (id: String?) -> Bool in id.map { place.groups.contains($0) } ?? true }
        return keys.flatMap { lines[$0] ?? [] }
            .filter { isIn($0.topic) && isIn($0.who) }
            .sorted { $0.order < $1.order }
    }

    private static func closest(_ lines: [DrawnLine]) -> [DrawnLine] {
        lines.filter { line in !lines.contains { $0.isCloser(than: line) } }
    }

    func decide(_ place: AccessPlace) -> AccessDecision {
        let found = matching(place)
        let others = found.filter { $0.item == nil }
        var decided = AccessDecision(level: start, readFrom: "dial", actFrom: "dial")
        read(others.filter { $0.line.see != nil }, into: &decided)
        act(others.filter { $0.line.act != nil }, into: &decided)
        if let item = found.first(where: { $0.item != nil && $0.item == place.item }) {
            if let own = item.reading {
                decided.level.see = own.see
                decided.level.hide = own.hide
                decided.level.when = own.when
                decided.readFrom = item.line.thing
            }
            if let own = item.line.act {
                decided.level.act = own
                decided.actFrom = item.line.thing
            }
        }
        // What takes one occurrence of an event away takes away all of them, since each says what the
        // others are.
        for line in found where line.item != nil && line.item != place.item {
            if let own = line.reading {
                if own.see < decided.level.see { decided.readFrom = line.line.thing }
                decided.level = decided.level.readingJoined(own)
            }
            if let own = line.line.act, own < decided.level.act {
                decided.level.act = own
                decided.actFrom = line.line.thing
            }
        }
        return decided
    }

    private func read(_ lines: [DrawnLine], into decided: inout AccessDecision) {
        let opening = Self.closest(lines.filter { !$0.closes })
        let before = decided.level.act
        for (index, line) in opening.enumerated() {
            guard let own = line.reading else { continue }
            if index == 0 || own.see < decided.level.see { decided.readFrom = line.line.thing }
            decided.level = index == 0 ? own : decided.level.readingJoined(own)
        }
        // A kind of sender anyone can be can only take away.
        for line in lines where line.closes && !opening.contains(where: { $0.isCloser(than: line) }) {
            guard let own = line.reading else { continue }
            if own.see < decided.level.see { decided.readFrom = line.line.thing }
            decided.level = decided.level.readingJoined(own)
        }
        decided.level.act = before
    }

    /// A topic is a guess, so it never lets a step go: it can only hold one back.
    private func act(_ lines: [DrawnLine], into decided: inout AccessDecision) {
        let opening = Self.closest(lines.filter { !$0.closes && $0.topic == nil })
        for (index, line) in opening.enumerated() {
            guard let own = line.line.act, index == 0 || own < decided.level.act else { continue }
            decided.level.act = own
            decided.actFrom = line.line.thing
        }
        for line in lines where (line.closes || line.topic != nil) && !opening.contains(where: { $0.isCloser(than: line) }) {
            guard let own = line.line.act, own < decided.level.act else { continue }
            decided.level.act = own
            decided.actFrom = line.line.thing
        }
    }
}

// MARK: What a change does

/// Two sets of rules, one after the other.
struct AccessComparison {
    let changes: [AccessChange]
    /// Something opens for someone, or a name comes to stand for something else, so the change has to
    /// be signed.
    let opens: Bool

    init(from before: AccessBook, to after: AccessBook) {
        let walk = AccessWalk(before, after)
        var changes: [AccessChange] = []
        for party in AccessParty.all(in: before, after).map(\.id) where walk.touches(party) {
            changes += walk.changes(for: party)
        }
        changes += AccessListed.changes(from: before, to: after)
        self.changes = changes
        opens = changes.contains(where: \.isWider) || walk.opensAnything || (before.linesOnly && !after.linesOnly)
            || after.groups.contains { Self.meansMore($0, than: before.groups) }
    }

    /// Whether a group means more than it did. A signature over a rule shows the name of its group and
    /// not who is in it, so what a name stands for is signed too, also while no rule names it. A new
    /// group with the name of one that is there is held to that one.
    private static func meansMore(_ group: AccessGroup, than before: [AccessGroup]) -> Bool {
        let key = { (one: AccessGroup) -> String in
            one.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
        let own = before.filter { $0.id == group.id }
        let known = own.isEmpty ? before.filter { key($0) == key(group) } : own
        return known.contains { was in
            group.kind != was.kind || group.name != was.name || group.match.contains { !was.match.contains($0) }
                || (group.kind == .topic && group.about != was.about)
        }
    }
}

/// The places two sets of rules are compared in.
private struct AccessWalk {
    let before: AccessBook
    let after: AccessBook
    private let places: [(thing: String, place: AccessPlace)]
    /// The areas each group does something in, in either set.
    private let does: [String: Set<AccessArea>]
    /// Groups that mean something else now, so other items may fall in or out.
    private let redefined: Set<String>

    init(_ before: AccessBook, _ after: AccessBook) {
        self.before = before
        self.after = after
        var counted: [String: Set<AccessArea>] = [:]
        var does: [String: Set<AccessArea>] = [:]
        for group in before.groups + after.groups {
            counted[group.id, default: []].formUnion(AccessArea.allCases.filter { AccessBook.counts(group, in: $0) })
            does[group.id, default: []].formUnion(AccessBook.areas(of: group))
        }
        self.does = does
        redefined = Set(after.groups.filter { group in
            before.groups.contains { $0.id == group.id && !Self.isSameMeaning($0, group) }
        }.map(\.id))
        places = Self.things(before, after).flatMap { thing in
            Self.places(thing, counted).map { (thing: thing, place: $0) }
        }
    }

    private static func isSameMeaning(_ one: AccessGroup, _ other: AccessGroup) -> Bool {
        one.kind == other.kind && one.match.sorted() == other.match.sorted()
            && (one.kind != .topic || (one.name == other.name && one.about == other.about))
    }

    /// The areas, each group, and whatever a rule starts from, once each.
    private static func things(_ books: AccessBook...) -> [String] {
        var all = AccessArea.allCases.map(\.thing)
        for book in books {
            all += book.groups.map { AccessThing.text([$0.id]) }
            all += book.lines.map(\.thing)
        }
        var seen: Set<String> = []
        return all.filter { seen.insert($0).inserted }
    }

    private static func places(_ thing: String, _ counted: [String: Set<AccessArea>]) -> [AccessPlace] {
        switch AccessThing(thing) {
        case .area(let area)?: [AccessPlace(area: area)]
        case .item(let area, let id)?: [AccessPlace(area: area, item: id)]
        case .group(let own, let ids)?:
            AccessArea.allCases.filter { area in
                (own == nil || own == area) && ids.allSatisfy { counted[$0]?.contains(area) == true }
            }.map { AccessPlace(area: $0, groups: ids) }
        case nil: []
        }
    }

    /// Whether anything is different for a party. A change of one party's rule leaves the rest alone.
    func touches(_ party: String) -> Bool {
        if before.edition != after.edition || before.dial != after.dial || before.groups != after.groups { return true }
        return before.lines.filter { $0.party == party } != after.lines.filter { $0.party == party }
    }

    /// Some rule opens something that no place shows by itself.
    var opensAnything: Bool {
        AccessParty.all(in: before, after).map(\.id).filter(touches).contains { party in
            AccessArea.allCases.contains { !opened(in: $0, for: party).isEmpty }
        }
    }

    /// A rule about someone that is not read in an area says nothing there, so it is left out, unless
    /// that is the only place where it opens something.
    func changes(for party: String) -> [AccessChange] {
        var found: [AccessChange] = [], elsewhere: [AccessChange] = []
        for area in AccessArea.allCases {
            let (shown, hidden) = changes(for: party, in: area)
            found += shown
            elsewhere += hidden
        }
        let told = Set(found.filter { !$0.opens.isEmpty }.map(\.thing))
        return found + elsewhere.filter { !told.contains($0.thing) }
    }

    private func changes(for party: String, in area: AccessArea) -> (shown: [AccessChange], hidden: [AccessChange]) {
        let opens = opened(in: area, for: party)
        let old = AccessPrepared(before, area, party), now = AccessPrepared(after, area, party)
        func at(_ thing: String, _ place: AccessPlace) -> AccessChange {
            let was = old.decide(place), next = now.decide(place)
            return AccessChange(
                party: party, thing: thing, area: area, before: was, after: next,
                isWider: opens[thing] != nil || !next.level.readsNoMore(than: was.level) || next.level.act > was.level.act,
                opens: opens[thing] ?? [])
        }
        let plain = at(area.thing, AccessPlace(area: area))
        var shown: [AccessChange] = [], hidden: [AccessChange] = []
        for (thing, place) in places where place.area == area {
            guard shows(thing, in: area) else {
                if opens[thing] != nil { hidden.append(at(thing, place)) }
                continue
            }
            var change = at(thing, place)
            if isRedrawn(thing, for: party) {
                change.isWider = true
                change.opens = Set(AccessHalf.allCases)
                shown.append(change)
                continue
            }
            let isDifferent = !change.before.level.isSame(as: change.after.level)
            // One that only follows its area is already told by the area.
            let follows = plain.before.level.isSame(as: change.before.level) && plain.after.level.isSame(as: change.after.level)
            let isTold = thing == plain.thing ? change.isWider || isDifferent : opens[thing] != nil || (isDifferent && !follows)
            if isTold { shown.append(change) }
        }
        return (shown, hidden)
    }

    /// Whether a rule can do anything in an area, so that a change of it there is worth showing.
    private func shows(_ thing: String, in area: AccessArea) -> Bool {
        guard case .group(_, let ids)? = AccessThing(thing) else { return true }
        return ids.allSatisfy { does[$0]?.contains(area) == true }
    }

    private func isRedrawn(_ thing: String, for party: String) -> Bool {
        guard case .group(_, let ids)? = AccessThing(thing), ids.contains(where: { redefined.contains($0) }) else { return false }
        return (before.lines + after.lines).contains { $0.party == party && $0.thing == thing }
    }

    // MARK: What opens, for any mix of groups an item could be in

    private static let dial = "dial"

    private func says(_ line: DrawnLine, _ half: AccessHalf) -> Bool {
        half == .see ? line.line.see != nil : line.line.act != nil
    }

    /// Whether `one` gives more than `other` in this half.
    private func gives(_ half: AccessHalf, _ one: DrawnLine, _ other: DrawnLine) -> Bool {
        if half == .act { return (one.line.act ?? 0) > (other.line.act ?? 0) }
        let level = { (line: AccessLine) -> AccessLevel in
            AccessLevel(see: line.see ?? 0, hide: Set(line.hide ?? []), act: 0, when: line.when)
        }
        return !level(one.line).readsNoMore(than: level(other.line))
    }

    private func lines(_ book: AccessBook, _ area: AccessArea, _ party: String, _ half: AccessHalf) -> [DrawnLine] {
        let own = DrawnLine.all(in: book, area, party).filter { says($0, half) }
        // The area's own rule stands in for the dial.
        if own.contains(where: { $0.line.thing == area.thing }) { return own }
        let start = AccessDial.start(book, area, party)
        let line = AccessLine(
            party: party, thing: Self.dial, see: start.see, hide: AccessHide.ordered(start.hide), act: start.act,
            when: start.when)
        return own + [DrawnLine(line: line, order: own.count, isOwn: false)]
    }

    /// The things whose rules open something in this area: a rule that gives more than one it now
    /// overrides, or one that is gone and held back another.
    private func opened(in area: AccessArea, for party: String) -> [String: Set<AccessHalf>] {
        var found: [String: Set<AccessHalf>] = [:]
        for half in AccessHalf.allCases {
            let was = lines(before, area, party, half), now = lines(after, area, party, half)
            let isBase = { (line: DrawnLine) -> Bool in line.line.thing == Self.dial || line.line.thing == area.thing }
            let key = { (line: DrawnLine) -> String in isBase(line) ? "" : line.line.thing }
            let shown = { (line: DrawnLine) -> String in line.line.thing == Self.dial ? area.thing : line.line.thing }
            for line in now {
                if let old = was.last(where: { key($0) == key(line) }) {
                    if gives(half, line, old) { found[shown(line), default: []].insert(half) }
                } else if !line.closes, half == .see || line.topic == nil, overrides(line, was, half) {
                    // What only ever closes overrides nothing.
                    found[shown(line), default: []].insert(half)
                }
            }
            for old in was where !now.contains(where: { key($0) == key(old) }) {
                let isUncovered = now.contains { line in
                    // One about a single item may be about something kept in the one that is gone.
                    let isLeft = line.item == nil || old.item == nil
                        ? !isUnder(line, old) : half == .see && (area == .calendar || area == .todos)
                    return isLeft && gives(half, line, old)
                }
                if isUncovered { found[shown(old), default: []].insert(half) }
            }
        }
        return found
    }

    private func isUnder(_ one: DrawnLine, _ other: DrawnLine) -> Bool {
        other.line.thing == Self.dial ? one.line.thing != Self.dial : one.isCloser(than: other)
    }

    /// Whether a new rule gives more than an old one it is closer than, which no other rule gave before.
    private func overrides(_ line: DrawnLine, _ was: [DrawnLine], _ half: AccessHalf) -> Bool {
        let had = was.filter { old in
            old.line.thing != Self.dial && !old.closes && !(half == .act && old.topic != nil) && old.covers(line)
                && !gives(half, line, old)
        }
        return was.contains { old in
            isUnder(line, old) && gives(half, line, old) && !had.contains { isUnder($0, old) }
        }
    }
}
