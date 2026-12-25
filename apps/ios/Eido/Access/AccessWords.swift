import Foundation

/// The words of the access rules, the same as the web app's (`packages/schemas/src/access/words.ts`).
/// A rule's sentence has them; everything shorter is a piece of it.
enum AccessWords {
    static func area(_ area: AccessArea) -> String {
        switch area {
        case .email: "Email"
        case .texts: "Texts"
        case .money: "Money"
        case .docs: "Documents"
        case .calendar: "Calendar"
        case .todos: "To-dos"
        }
    }

    /// Every area, or these by name: "email and documents".
    static func areas(_ areas: [AccessArea]) -> String {
        if areas.count == AccessArea.allCases.count { return "anything" }
        return list(areas.map { $0 == .calendar ? "the calendar" : area($0).lowercased() })
    }

    static func hide(_ kind: AccessHide) -> String {
        switch kind {
        case .numbers: "Account numbers"
        case .sensitive: "Sensitive subjects"
        case .contact: "Contact details"
        case .amounts: "Amounts"
        case .people: "Names"
        case .when: "Places and dates"
        }
    }

    static func symbol(_ area: AccessArea) -> String {
        switch area {
        case .email: "envelope"
        case .texts: "message"
        case .money: "banknote"
        case .docs: "doc.text"
        case .calendar: "calendar"
        case .todos: "checkmark.circle"
        }
    }

    static func symbol(_ party: AccessParty) -> String { party.isOnMac ? "laptopcomputer" : "cloud" }

    static func capital(_ words: String) -> String { words.prefix(1).uppercased() + words.dropFirst() }

    /// "a, b and c".
    static func list(_ items: [String]) -> String {
        guard items.count > 1, let last = items.last else { return items.first ?? "" }
        return "\(items.dropLast().joined(separator: ", ")) and \(last)"
    }

    /// "Email, Texts, Money and 2 more".
    static func shortList(_ names: [String]) -> String {
        names.count <= 3 ? names.joined(separator: ", ") : "\(names.prefix(3).joined(separator: ", ")) and \(names.count - 3) more"
    }

    static func hidden(_ kinds: Set<AccessHide>) -> String { list(AccessHide.ordered(kinds).map { hide($0).lowercased() }) }

    /// "All six kinds", "4 kinds", "Amounts" or "Nothing".
    static func hiddenShort(_ kinds: Set<AccessHide>) -> String {
        guard let only = AccessHide.ordered(kinds).first else { return "Nothing" }
        if kinds.count == AccessHide.allCases.count { return "All six kinds" }
        return kinds.count == 1 ? hide(only) : "\(kinds.count) kinds"
    }

    /// The amounts the owner can choose from. The Mac can hold any amount between.
    static let stops = [0, 5, 15, 25, 45, 65, 85, 100]

    /// The stop an amount reads as.
    static func stop(_ see: Int) -> Int { stops.firstIndex { Self.see($0, nil) == Self.see(see, nil) } ?? 0 }

    /// How much gets through, as a rule's sentence says it.
    static func see(_ see: Int, _ area: AccessArea?) -> String {
        switch see {
        case ...0: "nothing"
        case ...10: area == .calendar ? "only busy times" : "only a count"
        case ...20: "only who and when"
        case ..<30: about(area)
        case ..<55: "a short summary"
        case ..<80: "a summary"
        case ..<96: "most"
        default: "every word"
        }
    }

    private static func about(_ area: AccessArea?) -> String {
        switch area {
        case .texts?: "who, when and a line eido writes about what was said"
        case .docs?, .calendar?, .todos?: "who, when and the title"
        default: "who, when and the subject"
        }
    }

    /// What a party may do, as a rule's sentence says it. `isNamed`: the rule is for one person or company.
    static func act(_ party: String, _ area: AccessArea?, _ act: Int, isNamed: Bool = false) -> String {
        if act == 0 { return "change nothing" }
        if act == 1 { return "asks before every change" }
        if isNamed, party != "eido", area == .email { return "sends to them without asking, and asks for the rest" }
        return unasked(party, area) ?? "makes some changes without asking, and asks for the rest"
    }

    private static func unasked(_ party: String, _ area: AccessArea?) -> String? {
        switch (party, area) {
        case ("claude", .email?): "sends without asking to businesses you\u{2019}ve emailed before, and asks for the rest"
        case ("claude", .todos?): "changes to-dos without asking; you can undo them; reminders still ask"
        case ("eido", .email?): "drafts, labels, archives and marks read without asking, and asks for the rest"
        case ("eido", .calendar?): "changes events that are only yours without asking, and asks for the rest"
        case ("eido", .docs?): "creates, renames and moves files without asking, and asks for the rest"
        case ("eido", .todos?): "adds to-dos without asking, and asks for the rest"
        default: nil
        }
    }

    /// The limits of what runs without asking, for a tip.
    static func limits(_ party: String, _ area: AccessArea) -> String? {
        switch (party, area) {
        case ("claude", .email):
            "At most 10 emails a day, to 5 people each. Links, secrets, and words about money, contracts, taxes, law or health always ask."
        case ("claude", .todos): "What eido did shows the changes together, with one Undo."
        case ("eido", .email), ("eido", .calendar), ("eido", .docs), ("eido", .todos):
            "What you didn\u{2019}t ask for, or looks private, waits too."
        default: nil
        }
    }

    /// What a party gets and may do, in a few words: "A short summary, asks first".
    static func short(_ level: AccessLevel, _ area: AccessArea, reads: Bool) -> String {
        let act = level.act == 0 ? nil : level.act == 1 ? "asks first" : "some without asking"
        if !reads { return act.map(capital) ?? "Changes nothing" }
        let see = level.see > 0 ? Self.see(level.see, area) : nil
        let words = [see, act].compactMap { $0 }.joined(separator: ", ")
        return words.isEmpty ? "Nothing" : capital(words)
    }

    /// Said wherever a signature lets a party outside the Mac have something.
    static func leavesMac(_ who: String) -> String {
        "What \(who) reads leaves your Mac and can\u{2019}t be taken back. Hiding works well, not perfectly."
    }

    static func drops(_ count: Int) -> String {
        count == 1 ? "1 change that waits for you will be dropped." : "\(count) changes that wait for you will be dropped."
    }
}

// MARK: A rule as a sentence

/// What the owner can change in a rule's sentence.
enum AccessBlank: Sendable { case party, see, area, topic, who, hide, act }

/// One stretch of a rule's sentence. A blank left empty says that it means any.
struct AccessPhrase: Equatable, Sendable {
    let text: String
    var blank: AccessBlank?
    var isEmpty = false
}

extension AccessBook {
    func name(_ thing: String) -> String {
        guard let parts = self.parts(thing) else { return "" }
        let area = parts.area.map(AccessWords.area)
        if parts.item != nil { return "One item in \(area ?? "")" }
        let name = [parts.topic?.name, parts.who.map { parts.topic == nil ? $0.name : Self.inSentence($0) }]
            .compactMap { $0 }.map(ApprovalText.line).joined(separator: " from ")
        if name.isEmpty { return area ?? "" }
        return area.map { "\(name) in \($0)" } ?? name
    }

    /// A kind of sender reads on from the words before it.
    fileprivate static func inSentence(_ group: AccessGroup) -> String {
        group.kind == .sender ? group.name.prefix(1).lowercased() + group.name.dropFirst() : group.name
    }

    /// The rule on screen in words, as `sentenceOf` in the web app writes it. With no rule of its own,
    /// what is on screen comes from wider ones, which differ by area, so the sentence is about `area`.
    func sentence(_ pair: AccessPair, in area: AccessArea) -> [AccessPhrase] {
        let place = self.place(pair.thing, in: area)
        let line = self.line(pair)
        var parts = self.parts(pair.thing) ?? AccessParts()
        if line == nil, parts.area == nil { parts.area = place.area }
        let party = AccessParty.all(in: self).first { $0.id == pair.party }
        let level = decision(at: place, for: pair.party).level
        let reads = party?.reads ?? true
        let areas = parts.area.map { [$0] } ?? parts.areas
        let only = areas.count == 1 ? areas.first : nil
        // It counts in more than one area, and what the rule leaves out is not the same in each.
        let isWide = line != nil && parts.area == nil
        let followsReading = isWide && line?.see == nil

        var said = [AccessPhrase(text: party?.name ?? pair.party, blank: .party)]
        if reads {
            said.append(AccessPhrase(text: " gets "))
            said.append(followsReading
                ? AccessPhrase(text: "as much as it does now", blank: .see, isEmpty: true)
                : AccessPhrase(text: AccessWords.see(level.see, only), blank: .see))
            said.append(AccessPhrase(text: level.see == 0 && !followsReading ? " from " : " of "))
        } else {
            said.append(AccessPhrase(text: " works on "))
        }
        said.append(Self.areaPhrase(parts))
        said += Self.aboutPhrases(parts)
        if reads, level.see > 0, !followsReading {
            said.append(AccessPhrase(text: ", with "))
            said.append(level.hide.isEmpty
                ? AccessPhrase(text: "nothing else", blank: .hide, isEmpty: true)
                : AccessPhrase(text: AccessWords.hidden(level.hide), blank: .hide))
            said.append(AccessPhrase(text: " hidden"))
        }
        let acting = areas.filter { AccessKinds.mostAct(pair.party, $0) > 0 }
        if !acting.isEmpty {
            if isWide, line?.act == nil {
                said.append(AccessPhrase(text: ", and "))
                said.append(AccessPhrase(text: "asks as it does now", blank: .act, isEmpty: true))
            } else {
                let words = AccessWords.act(
                    pair.party, acting.count == 1 ? acting.first : nil, level.act, isNamed: parts.isNamed)
                said.append(AccessPhrase(text: level.act == 0 ? ", and may " : ", and "))
                said.append(AccessPhrase(text: words, blank: .act))
            }
        }
        return said + [AccessPhrase(text: ".")]
    }

    private static func areaPhrase(_ parts: AccessParts) -> AccessPhrase {
        if let area = parts.area { return AccessPhrase(text: AccessWords.areas([area]), blank: .area) }
        let areas = parts.areas
        var widest = parts
        widest.topic = nil
        widest.who = parts.who.map {
            AccessGroup(id: $0.id, kind: $0.kind, name: $0.name, match: $0.match, about: $0.about, areas: [])
        }
        return AccessPhrase(
            text: areas.isEmpty ? "nowhere yet" : AccessWords.areas(areas), blank: .area,
            isEmpty: areas.count == widest.areas.count)
    }

    private static func aboutPhrases(_ parts: AccessParts) -> [AccessPhrase] {
        if parts.item != nil { return [AccessPhrase(text: ", for this one item only")] }
        return [
            AccessPhrase(text: parts.topic == nil ? " about " : " that looks to be about "),
            AccessPhrase(text: parts.topic.map { ApprovalText.line($0.name) } ?? "any topic", blank: .topic, isEmpty: parts.topic == nil),
            AccessPhrase(text: " from "),
            AccessPhrase(text: parts.who.map { ApprovalText.line(inSentence($0)) } ?? "anyone", blank: .who, isEmpty: parts.who == nil),
        ]
    }

    /// What a wrong guess does, for a rule about a topic: it is never certain, so the owner sees this
    /// beside the rule.
    func guess(_ pair: AccessPair, in area: AccessArea) -> String? {
        guard let topic = parts(pair.thing)?.topic, line(pair) != nil else { return nil }
        let here = place(pair.thing, in: area)
        var elsewhere = here
        elsewhere.groups.removeAll { $0 == topic.id }
        let level = decision(at: here, for: pair.party).level
        let missed = decision(at: elsewhere, for: pair.party).level
        if !level.readsNoMore(than: missed) {
            let name = AccessParty.all(in: self).first { $0.id == pair.party }?.name ?? pair.party
            return "A wrong guess would show \(name) \(AccessWords.see(level.see, here.area)) of something else."
        }
        if !missed.readsNoMore(than: level) || level.act < missed.act {
            return "eido can miss one. What it misses follows the rule for the area."
        }
        return nil
    }
}

// MARK: What a change does, in words

/// One line of what a change does, in the words of the rule it shows on.
struct AccessRow: Equatable, Sendable {
    let pair: AccessPair
    let name: String
    let text: String
    let isWider: Bool
    /// What stands behind the names in it.
    let holdings: [AccessHolding]
}

/// What a change of the rules does (`apps/web/lib/access/changes.ts`).
enum AccessRows {
    private static let arrow = " \u{2192} "

    /// What is so now and what a change makes it: "nothing → a short summary".
    static func fromTo(_ was: String, _ now: String) -> String { "\(was)\(arrow)\(now)" }

    /// The words of a change as VoiceOver reads them, which has no good word for an arrow.
    static func aloud(_ text: String) -> String { text.replacingOccurrences(of: arrow, with: " to ") }

    private struct Key: Hashable {
        let party: String
        let thing: String
        let isWider: Bool
        let words: String
    }

    static func of(_ changes: [AccessChange], from saved: AccessBook, to draft: AccessBook) -> [AccessRow] {
        // A group only one of them has is still named.
        var known = draft
        known.groups += saved.groups.filter { old in !draft.groups.contains { $0.id == old.id } }
        let reads = Dictionary(
            AccessParty.all(in: saved, draft).map { ($0.id, $0.reads) }, uniquingKeysWith: { first, _ in first })
        let whole = changes.filter { $0.thing == $0.area.thing }
        var order: [Key] = []
        var found: [Key: (change: AccessChange, areas: [AccessArea])] = [:]
        for change in changes {
            let parts = known.parts(change.thing) ?? AccessParts()
            guard parts.areas.contains(change.area) else { continue }
            // What only follows its area is told by the area's own line.
            let own = whole.first { $0.party == change.party && $0.area == change.area }
            let follows = Self.follows(change, own)
            let before = follows ? withAct(change.before.level, change.after.level.act) : change.before.level
            let words = difference(
                change, isNamed: parts.isNamed, before: before, reads: reads[change.party] ?? true)
            if words.isEmpty, follows || before.act != change.after.level.act { continue }
            let key = Key(party: change.party, thing: change.thing, isWider: change.isWider, words: words)
            if found[key] == nil { order.append(key) }
            found[key, default: (change: change, areas: [])].areas.append(change.area)
        }
        return order.compactMap { key in
            guard let one = found[key] else { return nil }
            let pair = AccessPair(thing: key.thing, party: key.party)
            return AccessRow(
                pair: pair, name: known.ruleName(pair, in: one.areas),
                text: key.words.isEmpty ? forMore(one.change, reads: reads[key.party] ?? true) : key.words,
                isWider: key.isWider, holdings: known.holdings(key.thing))
        }
    }

    private static func follows(_ change: AccessChange, _ own: AccessChange?) -> Bool {
        guard let own, own != change else { return false }
        return change.after.actFrom != change.thing && change.before.actFrom != change.thing
            && own.before.level.act == change.before.level.act && own.after.level.act == change.after.level.act
    }

    private static func withAct(_ level: AccessLevel, _ act: Int) -> AccessLevel {
        AccessLevel(see: level.see, hide: level.hide, act: act)
    }

    /// Nothing differs for an item this rule alone is about. Another item changes: one that more rules
    /// speak of, or that a new name or address brings in.
    private static func forMore(_ change: AccessChange, reads: Bool) -> String {
        reads
            ? "\(AccessWords.see(change.after.level.see, change.area)) of more than before"
            : "\(AccessWords.act(change.party, change.area, change.after.level.act)), for more than before"
    }

    private static func difference(_ change: AccessChange, isNamed: Bool, before: AccessLevel, reads: Bool) -> String {
        // What eido has no way to do there is no change, whatever a rule says.
        let most = AccessKinds.mostAct(change.party, change.area)
        let after = change.after.level
        return difference(
            party: change.party, area: change.area, isNamed: isNamed, before: withAct(before, min(before.act, most)),
            after: withAct(after, min(after.act, most)), reads: reads)
    }

    /// Only what is different: "nothing → a short summary; names no longer hidden".
    static func difference(
        party: String, area: AccessArea, isNamed: Bool = false, before: AccessLevel, after: AccessLevel, reads: Bool
    ) -> String {
        var words: [String] = []
        if reads {
            let now = AccessWords.see(after.see, area), was = AccessWords.see(before.see, area)
            if now != was {
                words.append(AccessRows.fromTo(was, now))
            } else if after.see != before.see {
                words.append(after.see > before.see ? "a longer summary" : "a shorter one")
            }
            if before.see > 0, after.see > 0 {
                let shown = before.hide.subtracting(after.hide), hidden = after.hide.subtracting(before.hide)
                if !shown.isEmpty { words.append("\(AccessWords.hidden(shown)) no longer hidden") }
                if !hidden.isEmpty { words.append("\(AccessWords.hidden(hidden)) hidden too") }
            }
        }
        if after.act != before.act { words.append(acts(party, area, from: before.act, to: after.act, isNamed: isNamed)) }
        return words.joined(separator: "; ")
    }

    private static func acts(_ party: String, _ area: AccessArea, from before: Int, to after: Int, isNamed: Bool) -> String {
        if after == 0 { return "may change nothing" }
        if after == 1, before == 0 { return "may ask to make changes" }
        if party == "claude", area == .todos, after == 2 { return "changes them without asking" }
        return AccessWords.act(party, area, after, isNamed: isNamed)
    }
}

extension AccessBook {
    /// "Garden in email and documents for Claude".
    func ruleName(_ pair: AccessPair, in areas: [AccessArea] = []) -> String {
        let isPlaced = parts(pair.thing)?.area != nil
        let place = areas.isEmpty || isPlaced ? "" : " in \(AccessWords.areas(areas))"
        let party = AccessParty.all(in: self).first { $0.id == pair.party }?.name ?? pair.party
        return "\(name(pair.thing))\(place) for \(party)"
    }

    /// The rules of these that `next` no longer has, by name.
    func gone(in next: AccessBook) -> [String] {
        let kept = Set(next.lines.map(\.pair))
        return lines.filter { !kept.contains($0.pair) }.map { ruleName($0.pair) }
    }

    var dialStop: AccessDial? {
        guard let stops = AccessDial.edition(edition), stops.indices.contains(dial) else { return nil }
        return stops[dial]
    }
}

extension AccessOffer {
    /// The offer as short as its difference from today.
    var row: (name: String, text: String) {
        let reads = party != "eido"
        let words = AccessRows.difference(party: party, area: area, before: before, after: after, reads: reads)
        // A summary of the mail is also what eido answers from, and who wrote is who is owed a reply.
        var more: [String] = []
        if reads, area == .email {
            if before.see < 30, after.see >= 30 { more.append("answers its questions") }
            if before.see < 11, after.see >= 11 { more.append("says who\u{2019}s owed a reply") }
        }
        return (
            name: party == "claude" ? AccessWords.area(area) : "\(AccessWords.area(area)) for eido",
            text: more.isEmpty ? words : "\(words). eido also \(more.joined(separator: " and "))")
    }
}

// MARK: What the first rules left over

enum AccessLeftovers {
    /// What stopped with the update to access rules, or nil when nothing did.
    static func stopped(_ stopped: [String]) -> String? {
        let parts = [
            stopped.contains("questions") ? "ask eido questions" : nil,
            stopped.contains("replies") ? "see who is owed a reply" : nil,
        ].compactMap { $0 }
        return parts.isEmpty ? nil : "Claude can\u{2019}t \(parts.joined(separator: " or ")) until you let it."
    }

    /// What signing these rules switches on again beside what they open, because a signature ends what
    /// the owner had switched off before there were rules. One whose area gives nothing stays off.
    static func backOn(_ off: [String], with book: AccessBook) -> String? {
        let back = off.filter { name in
            guard let tool = tools[name], let area = tool.area else { return true }
            let level = book.decision(AccessPair(thing: area.thing, party: "claude"), in: area).level
            return (name.hasPrefix("propose_") ? level.act : level.see) > 0
        }.map { tools[$0]?.words ?? $0.replacingOccurrences(of: "_", with: " ") }
        return back.isEmpty ? nil : "Also back on, though you had switched it off: \(back.joined(separator: ", "))."
    }

    private static let tools: [String: (words: String, area: AccessArea?)] = [
        "approvals_waiting": ("what waits for you", nil), "proposal_status": ("how a change ended", nil),
        "connector_health": ("which apps work", nil), "reply_tracking": ("who is owed a reply", .email),
        "ask_local": ("questions to eido", nil), "look": ("looking things up", nil),
        "things_list": ("to-do lists", .todos), "things_due": ("to-dos that are due", .todos),
        "things_todo": ("one to-do", .todos), "things_projects": ("projects", .todos),
        "things_areas_tags": ("tags", .todos), "reminders_list": ("reminders", .todos),
        "calendar_busy": ("busy times", .calendar), "calendar_events": ("events", .calendar),
        "calendar_list": ("calendars", .calendar), "propose_email": ("writing email", .email),
        "propose_things_todo": ("adding to-dos", .todos), "propose_things_schedule": ("scheduling to-dos", .todos),
        "propose_things_complete": ("completing to-dos", .todos), "propose_things_update": ("changing to-dos", .todos),
        "propose_things_cancel": ("cancelling to-dos", .todos), "propose_things_project": ("adding projects", .todos),
        "propose_reminder": ("adding reminders", .todos), "propose_reminder_complete": ("completing reminders", .todos),
        "propose_calendar_event": ("adding events", .calendar),
        "propose_calendar_event_update": ("changing events", .calendar),
    ]
}
