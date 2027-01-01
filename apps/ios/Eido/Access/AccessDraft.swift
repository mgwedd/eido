import Foundation

/// The blanks a rule fills.
struct AccessParts: Equatable, Sendable {
    var area: AccessArea?
    var item: String?
    var topic: AccessGroup?
    var who: AccessGroup?

    var groups: [AccessGroup] { [topic, who].compactMap { $0 } }

    /// The areas it counts in: the one it names, or those all its groups count in.
    var areas: [AccessArea] {
        AccessArea.allCases.filter { one in
            (area == nil || area == one) && groups.allSatisfy { AccessBook.areas(of: $0).contains(one) }
        }
    }

    /// It is about one person or company, not a kind of sender or anyone.
    var isNamed: Bool { who?.kind == .person || who?.kind == .company }

    /// It is about a kind of sender that anyone can be, so it only takes away.
    var onlyCloses: Bool { who.map { !AccessBook.opens($0) } ?? false }

    /// Its thing, in `area` alone.
    func thing(in area: AccessArea) -> String { AccessThing.text(groups.map(\.id), in: area) }
}

/// Changing the rules, one at a time, as the web app does (`apps/web/lib/access/draft.ts`).
extension AccessBook {
    /// Nil when the thing names a group these rules do not have.
    func parts(_ thing: String) -> AccessParts? {
        switch AccessThing(thing) {
        case nil: return nil
        case .area(let area)?: return AccessParts(area: area)
        case .item(let area, let id)?: return AccessParts(area: area, item: id)
        case .group(let area, let ids)?:
            let found = groups.filter { ids.contains($0.id) }
            guard found.count == ids.count else { return nil }
            return AccessParts(
                area: area, topic: found.first { $0.kind == .topic }, who: found.first { $0.kind != .topic })
        }
    }

    /// The one place of a thing to show: in `area` when the thing is found there.
    func place(_ thing: String, in area: AccessArea) -> AccessPlace {
        let parts = self.parts(thing) ?? AccessParts()
        if let item = parts.item { return AccessPlace(area: parts.area ?? area, item: item) }
        let areas = parts.areas
        return AccessPlace(area: areas.contains(area) ? area : areas.first ?? area, groups: parts.groups.map(\.id))
    }

    /// What a party gets and may do, never more than eido can do there at all.
    func decision(_ pair: AccessPair, in area: AccessArea) -> AccessDecision {
        decision(at: place(pair.thing, in: area), for: pair.party)
    }

    func decision(at place: AccessPlace, for party: String) -> AccessDecision {
        var found = decide(place, for: party)
        found.level.act = min(found.level.act, AccessKinds.mostAct(party, place.area))
        return found
    }

    func line(_ pair: AccessPair) -> AccessLine? { lines.first { $0.pair == pair } }

    /// These rules with this one in the place of the pair's own. One that sets nothing is taken out.
    func with(_ line: AccessLine) -> AccessBook {
        let isEmpty = line.see == nil && line.act == nil
        var next = self
        if let index = lines.firstIndex(where: { $0.pair == line.pair }) {
            if isEmpty { next.lines.remove(at: index) } else { next.lines[index] = line }
        } else if !isEmpty {
            next.lines.append(line)
        }
        return next
    }

    /// The pair follows the next wider rule again.
    func without(_ pair: AccessPair) -> AccessBook { with(AccessLine(party: pair.party, thing: pair.thing)) }

    /// The most a pair can be given to read. Nil when that is everything.
    func readLimit(_ pair: AccessPair, in area: AccessArea) -> AccessLevel? {
        guard parts(pair.thing)?.onlyCloses == true else { return nil }
        return without(pair).decision(pair, in: area).level
    }

    /// The most a pair can be let do. A topic is a guess and some senders can be anyone, so those only
    /// hold steps back.
    func actLimit(_ pair: AccessPair, in area: AccessArea) -> Int {
        let parts = self.parts(pair.thing)
        if parts?.topic == nil, parts?.onlyCloses != true {
            return AccessKinds.mostAct(pair.party, place(pair.thing, in: area).area)
        }
        return withoutAct(pair).decision(pair, in: area).level.act
    }

    private func withoutAct(_ pair: AccessPair) -> AccessBook {
        guard var line = self.line(pair) else { return self }
        line.act = nil
        return with(line)
    }

    func reading(
        _ see: Int, hiding hide: Set<AccessHide>, when: AccessWhen? = nil, for pair: AccessPair, in area: AccessArea
    ) -> AccessBook {
        var level = AccessLevel(see: see, hide: hide, act: 0)
        // Left out, when a model is asked stays as it is on screen.
        if AccessParty.isModel(pair.party) { level.when = when ?? whenNow(pair, in: area) }
        if let limit = readLimit(pair, in: area) { level = level.readingJoined(limit) }
        var line = self.line(pair) ?? AccessLine(party: pair.party, thing: pair.thing)
        line.see = level.see
        line.hide = AccessHide.ordered(level.hide)
        // `fails` is what a line that says nothing means.
        line.when = level.when == .fails ? nil : level.when
        return with(line)
    }

    /// When eido asks the pair's model, as things are on screen. Only a model has it.
    func whenNow(_ pair: AccessPair, in area: AccessArea) -> AccessWhen {
        if let line = self.line(pair), line.see != nil { return line.when ?? .fails }
        return decision(pair, in: area).level.when ?? .fails
    }

    /// The choices of when to ask a model that stay as they are picked, and why the others are off:
    /// for a kind of sender anyone can be, those that open no more than there is without its rule.
    func whenLimit(_ pair: AccessPair, in area: AccessArea) -> (choices: [AccessWhen], why: String?) {
        guard parts(pair.thing)?.onlyCloses == true else { return (AccessWhen.allCases, nil) }
        let most = without(pair).decision(pair, in: area)
        let choices = AccessWhen.allCases.filter { when in
            var asked = most.level
            asked.when = when
            return (asked.readingJoined(most.level).when ?? .fails) == when
        }
        if choices.count == AccessWhen.allCases.count { return (choices, nil) }
        let from = most.readFrom == "dial" ? "the main dial" : name(most.readFrom)
        return (choices, "The rest are off. Anyone can be this, so it\u{2019}s asked no more than \(from) says.")
    }

    /// Sets when eido asks a model: a rule of its own, with what the model gets now.
    func asking(_ when: AccessWhen, for pair: AccessPair, in area: AccessArea) -> AccessBook {
        guard AccessParty.isModel(pair.party) else { return self }
        let level = decision(pair, in: area).level
        return reading(level.see, hiding: level.hide, when: when, for: pair, in: area)
    }

    /// At the most a pair could do without a rule of its own, the rule has nothing to say, so it goes.
    func acting(_ act: Int, for pair: AccessPair, in area: AccessArea) -> AccessBook {
        let bare = withoutAct(pair)
        let most = actLimit(pair, in: area)
        if act >= most, bare.decision(pair, in: area).level.act >= most { return bare }
        var line = self.line(pair) ?? AccessLine(party: pair.party, thing: pair.thing)
        line.act = act
        return with(line)
    }

    // MARK: Stopping

    /// Whether a rule by itself lets something through, or lets something be done.
    private func gives(_ line: AccessLine) -> Bool {
        let parts = self.parts(line.thing)
        if (line.see ?? 0) > 0 { return parts?.onlyCloses != true }
        return (line.act ?? 0) > 0 && parts?.topic == nil && parts?.onlyCloses != true
    }

    private static func shut(_ pair: AccessPair, reads: Bool, was line: AccessLine?) -> AccessLine {
        AccessLine(
            party: pair.party, thing: pair.thing, see: reads ? 0 : line?.see,
            hide: reads ? AccessHide.allCases : line?.hide, act: AccessParty.isModel(pair.party) ? nil : 0,
            when: reads ? nil : line?.when)
    }

    /// The party gets nothing from this any more and may change nothing there. A closer rule that would
    /// go on letting something through is closed with it. With `carried`, changes to to-dos that still
    /// run from a setting older than the rules end as well.
    func stopping(_ pair: AccessPair, carried: Bool) -> AccessBook {
        let reads = AccessParty.all(in: self).first { $0.id == pair.party }?.reads ?? true
        if case .area(let area)? = AccessThing(pair.thing) {
            return stopping(area, for: pair.party, reads: reads, carried: carried)
        }
        var next = with(Self.shut(pair, reads: reads, was: line(pair)))
        guard let own = parts(pair.thing), own.item == nil else { return next }
        let ids = Set(own.groups.map(\.id))
        for line in lines where line.party == pair.party && line.thing != pair.thing && gives(line) {
            guard let parts = self.parts(line.thing), parts.item == nil, ids.isSubset(of: parts.groups.map(\.id)),
                  own.area == nil || own.area == parts.area
            else { continue }
            next = next.with(Self.shut(line.pair, reads: reads, was: line))
        }
        return next
    }

    private func stopping(_ area: AccessArea, for party: String, reads: Bool, carried: Bool) -> AccessBook {
        var next = self
        for line in lines where line.party == party && gives(line) {
            guard let parts = self.parts(line.thing), parts.areas.contains(area) else { continue }
            // One that counts elsewhere too stays as it is there.
            let thing = parts.area != nil || parts.areas.count == 1 ? line.thing : parts.thing(in: area)
            let pair = AccessPair(thing: thing, party: party)
            // One that names the area already has its own turn.
            guard thing == line.thing || self.line(pair) == nil else { continue }
            next = next.with(Self.shut(pair, reads: reads, was: self.line(pair)))
        }
        let own = AccessPair(thing: area.thing, party: party)
        next = next.with(Self.shut(own, reads: reads, was: line(own)))
        if carried, area == .todos, party != "eido", !AccessParty.isModel(party) { next.linesOnly = true }
        return next
    }

    /// Earlier rules, to be signed again. What ended for good stays ended.
    func puttingBack(_ before: AccessBook) -> AccessBook {
        var next = before
        if linesOnly { next.linesOnly = true }
        return next
    }

    /// Every group, then every combination and single item with a rule of its own.
    var extras: [String] {
        var seen: Set<String> = []
        return (groups.map { AccessThing.text([$0.id]) } + lines.map(\.thing).filter { !$0.hasPrefix("area:") })
            .filter { seen.insert($0).inserted }
    }
}

// MARK: The newest defaults

/// Something the newest defaults would open that the owner's rules do not (`packages/schemas/src/access/review.ts`).
struct AccessOffer: Equatable, Identifiable, Sendable {
    let party: String
    let area: AccessArea
    let before: AccessLevel
    let after: AccessLevel

    var id: String { "\(party) \(area.rawValue)" }
}

extension AccessBook {
    /// `isChosen`: the owner has signed rules of their own, or answered the defaults.
    func offers(isChosen: Bool) -> [AccessOffer] {
        let next = suggested(isChosen: isChosen)
        return AccessParty.all(in: self).map(\.id).flatMap { party in
            AccessArea.allCases.compactMap { (area) -> AccessOffer? in
                let place = AccessPlace(area: area)
                let before = decide(place, for: party).level
                let after = Self.added(before, next.decide(place, for: party).level)
                guard !Self.isAlike(before, after) else { return nil }
                return AccessOffer(party: party, area: area, before: before, after: after)
            }
        }
    }

    /// The rules with the picked offers taken up. What was not picked, and what the defaults would
    /// narrow, stays as it is today.
    func taking(_ picked: Set<AccessOffer.ID>, isChosen: Bool) -> AccessBook {
        var next = suggested(isChosen: isChosen)
        let defaults = next
        var kept: [AccessLine] = []
        for party in AccessParty.all(in: self).map(\.id) {
            for area in AccessArea.allCases {
                let place = AccessPlace(area: area)
                let before = decide(place, for: party).level
                let after = defaults.decide(place, for: party).level
                let want = picked.contains("\(party) \(area.rawValue)") ? Self.added(before, after) : before
                guard !Self.isAlike(want, after) else { continue }
                kept.append(AccessLine(
                    party: party, thing: area.thing, see: want.see, hide: AccessHide.ordered(want.hide), act: want.act,
                    when: want.when))
            }
        }
        let replaced = Set(kept.map(\.pair))
        next.lines = next.lines.filter { !replaced.contains($0.pair) } + kept
        return next
    }

    /// Until the owner chose, an area's rule only repeats an earlier setting. What they had eido itself
    /// wait for stays.
    private func suggested(isChosen: Bool) -> AccessBook {
        var next = self
        next.edition = AccessDial.latest
        guard !isChosen else { return next }
        next.dial = AccessDial.suggested
        next.lines = lines.filter { $0.party == "eido" || !$0.thing.hasPrefix("area:") }
        return next
    }

    /// What taking up an offer gives: the new default, and nothing less than there is today.
    private static func added(_ before: AccessLevel, _ after: AccessLevel) -> AccessLevel {
        var level = after.readsNoMore(than: before) ? before : after
        level.act = max(before.act, after.act)
        return level
    }

    private static func isAlike(_ one: AccessLevel, _ other: AccessLevel) -> Bool {
        one.readsNoMore(than: other) && other.readsNoMore(than: one) && one.act == other.act
    }
}
