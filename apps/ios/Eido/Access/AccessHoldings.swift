import SwiftUI

/// What a group stands for behind its name: whose mail and numbers count as theirs, which kind of sender
/// it is, or what its topic is about. All of it is signed with the rules, so it is shown beside the name.
struct AccessHolding: Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let entries: [String]

    init(_ group: AccessGroup) {
        id = group.id
        name = ApprovalText.line(group.name)
        entries = Self.entries(group)
    }

    /// Empty for a kind of sender whose name says it already.
    static func entries(_ group: AccessGroup) -> [String] {
        switch group.kind {
        case .person, .company, .sender: group.match.map { entry($0, of: group) }.filter { $0 != group.name }
        case .topic: group.about.isEmpty ? [] : [ApprovalText.line(group.about)]
        }
    }

    /// One address, domain or number as it is, or a kind of sender in words.
    static func entry(_ text: String, of group: AccessGroup) -> String {
        (group.kind == .sender ? kinds[text] : nil) ?? ApprovalText.line(text)
    }

    /// The kinds of sender eido knows (`SENDER_KINDS`).
    private static let kinds = [
        "written": "Anyone I\u{2019}ve written to", "written-business": "Any business I\u{2019}ve written to",
        "new": "Someone I\u{2019}ve never written to", "bulk": "Newsletters and automatic mail",
    ]
}

extension AccessBook {
    /// What the groups of a rule stand for. Empty for one about an area or an item.
    func holdings(_ thing: String) -> [AccessHolding] {
        (parts(thing)?.groups ?? []).map { AccessHolding($0) }.filter { !$0.entries.isEmpty }
    }
}

/// A group that is not what it was when the rules were last signed, or what it is in force.
struct AccessGroupChange: Equatable, Identifiable, Sendable {
    struct Part: Equatable, Sendable {
        let label: String
        let entries: [String]
    }

    let id: String
    let name: String
    /// "New", "Changed" or "Taken out".
    let what: String
    let parts: [Part]

    /// Every group of `book` that differs, then those it no longer has. Rules that failed their check
    /// say nothing of what was signed, so then each group is new.
    static func all(in book: AccessBook, over sheet: AccessSheet) -> [AccessGroupChange] {
        let inForce = sheet.isVerified ? sheet.book.groups : []
        let signed = sheet.isVerified ? (sheet.signed ?? sheet.book).groups : []
        let found = book.groups.compactMap { (group) -> AccessGroupChange? in
            let own = { (groups: [AccessGroup]) -> AccessGroup? in groups.first { $0.id == group.id } }
            return change(from: own(signed), to: group) ?? change(from: own(inForce), to: group)
        }
        var kept = Set(book.groups.map(\.id))
        let gone = (signed + inForce).filter { kept.insert($0.id).inserted }
        return found + gone.map {
            AccessGroupChange(id: $0.id, name: ApprovalText.line($0.name), what: "Taken out", parts: [])
        }
    }

    /// Nil when both are the same, byte for byte but for the order of what they hold.
    private static func change(from was: AccessGroup?, to now: AccessGroup) -> AccessGroupChange? {
        let name = ApprovalText.line(now.name)
        guard let was else {
            let stands = Part(label: now.kind == .topic ? "Is about" : "Stands for", entries: AccessHolding.entries(now))
            return AccessGroupChange(
                id: now.id, name: name, what: "New",
                parts: (stands.entries.isEmpty ? [] : [stands]) + (now.areas.isEmpty ? [] : [areas("Counts in", now)])
                    + (now.showName ? [realName(now)] : []))
        }
        var parts: [Part] = []
        if !isSame(was.name, now.name) { parts.append(Part(label: "Was called", entries: [ApprovalText.line(was.name)])) }
        if was.kind != now.kind { parts.append(Part(label: "Was", entries: [kind(was)])) }
        let added = now.match.filter { !holds(was.match, $0) }, taken = was.match.filter { !holds(now.match, $0) }
        if !added.isEmpty { parts.append(Part(label: "Added", entries: added.map { AccessHolding.entry($0, of: now) })) }
        if !taken.isEmpty { parts.append(Part(label: "Taken out", entries: taken.map { AccessHolding.entry($0, of: was) })) }
        if !isSame(was.about, now.about) {
            let about = now.about.isEmpty ? "Nothing said" : ApprovalText.line(now.about)
            parts.append(Part(label: "Is about", entries: [about]))
            if !was.about.isEmpty { parts.append(Part(label: "Was about", entries: [ApprovalText.line(was.about)])) }
        }
        if Set(was.areas) != Set(now.areas) { parts += [areas("Counts in", now), areas("Counted in", was)] }
        if was.showName != now.showName { parts.append(realName(now)) }
        return parts.isEmpty ? nil : AccessGroupChange(id: now.id, name: name, what: "Changed", parts: parts)
    }

    private static func realName(_ group: AccessGroup) -> Part {
        Part(label: "Real name", entries: [group.showName ? "Always shows, everywhere" : "No longer always shows"])
    }

    /// Swift's own `==` takes two spellings that draw alike for one.
    private static func isSame(_ one: String, _ other: String) -> Bool { one.utf8.elementsEqual(other.utf8) }

    private static func holds(_ entries: [String], _ entry: String) -> Bool { entries.contains { isSame($0, entry) } }

    private static func kind(_ group: AccessGroup) -> String {
        switch group.kind {
        case .person: "A person"
        case .company: "A company"
        case .sender: "A kind of sender"
        case .topic: "A topic"
        }
    }

    /// Someone with no areas named counts wherever eido knows who an item is from.
    private static func areas(_ label: String, _ group: AccessGroup) -> Part {
        let named = AccessArea.allCases.filter { group.areas.contains($0) }.map(AccessWords.area)
        guard named.isEmpty else { return Part(label: label, entries: named) }
        return Part(label: label, entries: [group.kind == .topic ? "Nowhere" : "Anywhere eido knows who it is from"])
    }
}

// MARK: On screen

/// A few of what stands behind a name, and all of it after a tap.
struct AccessEntries: View {
    var label: String?
    let entries: [String]
    @State private var showsAll = false

    static let few = 3

    /// "ada@example.com, ada@example.org, example.net and 2 more".
    static func words(_ entries: [String], isWhole: Bool) -> String {
        isWhole ? entries.joined(separator: "\n") : AccessWords.shortList(entries)
    }

    var body: some View {
        if entries.count > Self.few {
            Button { showsAll.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    words
                    Image(systemName: showsAll ? "chevron.up" : "chevron.down").font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.muted)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityValue(showsAll ? "All shown" : "Shortened")
        } else if !entries.isEmpty {
            words
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let label { Text(verbatim: label).font(.footnote).foregroundStyle(Palette.muted) }
            Text(verbatim: Self.words(entries, isWhole: showsAll)).font(.subheadline).foregroundStyle(Palette.secondary)
        }
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .combine)
    }
}

/// What the groups of a rule stand for, each under its name where there are two.
struct AccessHoldingsView: View {
    let holdings: [AccessHolding]

    var body: some View {
        if !holdings.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(holdings) { holding in
                    AccessEntries(label: holdings.count > 1 ? holding.name : nil, entries: holding.entries)
                }
            }
        }
    }
}

/// The groups that a change of the rules signs anew, each with what is different.
struct AccessGroupChanges: View {
    let changes: [AccessGroupChange]

    var body: some View {
        if !changes.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: "People and topics")
                ThingRows {
                    ForEach(changes) { change in
                        VStack(alignment: .leading, spacing: 6) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: change.name).foregroundStyle(Palette.ink)
                                Text(verbatim: change.what).font(.subheadline).foregroundStyle(Palette.muted)
                            }
                            .accessibilityElement(children: .combine)
                            ForEach(change.parts, id: \.label) { AccessEntries(label: $0.label, entries: $0.entries) }
                        }
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }
}
