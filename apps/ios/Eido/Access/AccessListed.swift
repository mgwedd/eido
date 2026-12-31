import Foundation

/// One address, number or domain that an entry of a group stands for, as eido compares two of them.
enum AccessEntry: Equatable, Sendable {
    case address(String)
    case domain(String)
    case phone(String)

    /// Nil when it can match nothing.
    init?(_ text: String) {
        if let phone = Self.phone(text) {
            self = .phone(phone)
            return
        }
        var plain = Self.folded(text)
        if plain.hasPrefix("@") { plain.removeFirst() }
        if plain.contains("@") {
            guard let address = Self.address(plain) else { return nil }
            self = .address(address)
        } else {
            guard let domain = Self.domain(plain) else { return nil }
            self = .domain(domain)
        }
    }

    private static func folded(_ text: String) -> String {
        text.precomposedStringWithCompatibilityMapping
            .replacing(#/[\s\p{Cc}\p{Cf}]/#, with: "")
            .lowercased()
    }

    private static func domain(_ text: String) -> String? {
        let labels = #/(?:[\p{L}\p{N}](?:[\p{L}\p{N}\-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}\-]{2,63}/#
        return (4...253).contains(text.count) && text.wholeMatch(of: labels) != nil ? text : nil
    }

    /// The bare address: of `Name <address>`, what the angle brackets hold, never the name.
    private static func address(_ text: String) -> String? {
        let bare = folded(text.firstMatch(of: #/<([^<>]*)>\s*$/#).map { String($0.1) } ?? text)
        guard let at = bare.lastIndex(of: "@"), at != bare.startIndex else { return nil }
        var host = String(bare[bare.index(after: at)...])
        if host.hasSuffix(".") { host.removeLast() }
        return domain(host).map { "\(bare[..<at])@\($0)" }
    }

    /// A number in full, digits only. Ten digits with no country code are a North American number.
    private static func phone(_ text: String) -> String? {
        let plain = text.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        guard plain.wholeMatch(of: #/\+?[0-9\s().\-\/]+/#) != nil else { return nil }
        let digits = plain.filter { ("0"..."9").contains($0) }
        if plain.hasPrefix("+") { return digits.count >= 7 ? digits : nil }
        if digits.hasPrefix("00"), digits.count >= 9 { return String(digits.dropFirst(2)) }
        if digits.count == 10 { return "1\(digits)" }
        return digits.count >= 3 ? digits : nil
    }

    /// Whether everyone this entry matches is matched by `other` too.
    func isWithin(_ other: AccessEntry) -> Bool {
        guard case .domain(let wider) = other else { return self == other }
        let host: Substring
        switch self {
        case .phone: return false
        case .domain(let own): host = own[...]
        case .address(let own): host = own[own.index(after: own.lastIndex(of: "@") ?? own.startIndex)...]
        }
        return host == wider || host.hasSuffix(".\(wider)")
    }
}

/// Whose real name always shows, and how that changes (`packages/schemas/src/access/people.ts`). Like
/// the rest of this folder it only says what a change does: the gate decides.
enum AccessListed {
    private struct Listing {
        let id: String
        let name: String
        let entry: AccessEntry
        /// Whoever it matches is the one meant. Behind a domain is anyone who writes from it.
        let isSure: Bool
    }

    private static func listings(_ book: AccessBook) -> [Listing] {
        book.groups.flatMap { group -> [Listing] in
            guard group.showName, group.kind == .person || group.kind == .company else { return [] }
            return group.match.compactMap { text in
                guard let entry = AccessEntry(text) else { return nil }
                var isDomain = false
                if case .domain = entry { isDomain = true }
                return Listing(id: group.id, name: group.name, entry: entry, isSure: group.kind == .person && !isDomain)
            }
        }
    }

    private static func isSameName(_ one: String, _ other: String) -> Bool {
        let plain = { (name: String) in
            name.precomposedStringWithCompatibilityMapping.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
        }
        return plain(one) == plain(other)
    }

    /// The groups that make a real name show in `after` that `before` kept hidden: one more name, or
    /// one more person it belongs to.
    static func added(from before: AccessBook, to after: AccessBook) -> [String] {
        let had = listings(before)
        var seen: Set<String> = []
        return listings(after).filter { one in
            !had.contains { isSameName($0.name, one.name) }
                || !had.contains { old in
                    one.entry.isWithin(old.entry) && (old.isSure || (!one.isSure && isSameName(old.name, one.name)))
                }
        }
        .map(\.id)
        .filter { seen.insert($0).inserted }
    }

    /// Whose real name starts or stops showing, for each party something is hidden from. It counts while
    /// nothing is open to that party too: a name on the list must never wait there unsigned. An AI model
    /// that eido asks gets no real name either way.
    static func changes(from before: AccessBook, to after: AccessBook) -> [AccessChange] {
        let shown = added(from: before, to: after)
        let hidden = added(from: after, to: before).filter { !shown.contains($0) }
        let parties = AccessParty.all(in: before, after).filter { !$0.isModel && $0.reads }
        return parties.flatMap { party in
            (shown + hidden).map { id in
                // It holds in every area, and is told once, at the first where people are found.
                let place = AccessPlace(area: .email, groups: [id])
                let isShown = shown.contains(id)
                return AccessChange(
                    party: party.id, thing: AccessThing.text([id]), area: place.area,
                    before: before.decide(place, for: party.id), after: after.decide(place, for: party.id),
                    isWider: isShown, opens: isShown ? [.see] : [], name: isShown ? .shown : .hidden)
            }
        }
    }
}
