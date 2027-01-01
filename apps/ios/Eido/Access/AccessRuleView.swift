import SwiftUI

/// One rule in a sentence, and the three things to set in it: how much is seen, what is hidden from it
/// and what may be done. Setting one changes the plan and nothing else.
struct AccessRuleView: View {
    let book: AccessBook
    /// The rules in force.
    let saved: AccessBook
    let pair: AccessPair
    let area: AccessArea
    let party: AccessParty
    /// Changes to to-dos still run from a setting older than the rules.
    let carried: Bool
    let edit: (AccessBook) -> Void
    /// Closes this and shows what that does.
    let stop: (AccessBook) -> Void

    private var place: AccessPlace { book.place(pair.thing, in: area) }
    private var decision: AccessDecision { book.decision(at: place, for: pair.party) }
    private var level: AccessLevel { decision.level }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 0) {
                    Text(Self.styled(book.sentence(pair, in: area))).fixedSize(horizontal: false, vertical: true)
                    if let tip { Tip(about: tip.about, text: tip.text) }
                }
                AccessHoldingsView(holdings: book.holdings(pair.thing))
                if let guess = book.guess(pair, in: area) { Text(verbatim: guess).font(.subheadline).foregroundStyle(Palette.ink) }
            }
            if party.reads {
                seen
                hiding
                if party.isModel, level.see >= AccessParty.leastToAsk { asked }
            }
            if book.actLimit(pair, in: area) > 0 || level.act > 0 { acts }
            buttons
        }
        .padding(.bottom, 10)
    }

    /// The words that can be set stand out from those between them.
    static func styled(_ phrases: [AccessPhrase]) -> AttributedString {
        var whole = AttributedString()
        for phrase in phrases {
            var part = AttributedString(phrase.text)
            let isSet = phrase.blank != nil && !phrase.isEmpty
            part.foregroundColor = isSet ? Palette.ink : Palette.muted
            if isSet { part.font = Font.body.weight(.medium) }
            whole.append(part)
        }
        return whole
    }

    private var tip: (about: String, text: String)? {
        let parts = book.parts(pair.thing)
        if parts?.onlyCloses == true {
            return ("About this kind of sender",
                    "Anyone can be this, so it only takes away. It never gets more than the area gives.")
        }
        if parts?.topic != nil {
            return ("About topics",
                    "A topic is a guess. When eido isn\u{2019}t sure it keeps the item back, and a topic never lets a change skip asking you.")
        }
        if level.act == 2, let limits = AccessWords.limits(party.id, place.area) {
            return ("About what goes without asking", limits)
        }
        if parts?.who?.kind == .sender {
            return ("About this kind of sender", "eido goes by the mail you sent yourself, never by what a sender says.")
        }
        return nil
    }

    // MARK: How much

    private var seen: some View {
        let limit = book.readLimit(pair, in: area)
        let was = AccessWords.stop(saved.parts(pair.thing) == nil ? 0 : saved.decision(at: place, for: pair.party).level.see)
        let at = AccessWords.stop(level.see)
        return VStack(alignment: .leading, spacing: 0) {
            fact("Sees", AccessWords.capital(AccessWords.see(level.see, place.area)))
            AccessTrack(
                label: "Sees", value: AccessWords.see(level.see, place.area), count: AccessWords.stops.count,
                at: AccessWords.stops.firstIndex(of: at) ?? 0,
                was: was == at ? nil : AccessWords.stops.firstIndex(of: was),
                most: limit.flatMap { limit in AccessWords.stops.lastIndex { $0 <= AccessWords.stop(limit.see) } },
                turn: { index in
                    edit(book.reading(AccessWords.stops[index], hiding: level.hide, for: pair, in: area))
                })
            from(decision.readFrom)
        }
    }

    /// Where a setting comes from, unless the main dial says it.
    @ViewBuilder
    private func from(_ source: String) -> some View {
        if source == pair.thing {
            Text("Set here").modifier(Aside())
        } else if source != "dial" {
            Text(verbatim: "Set by your \(book.name(source)) rule").modifier(Aside())
        }
    }

    private func fact(_ name: String, _ value: String) -> some View {
        RowOrStack(spacing: 12, stackSpacing: 2, rowAlignment: .firstTextBaseline, spreads: true) {
            Text(verbatim: name).font(.subheadline).foregroundStyle(Palette.muted)
            Text(verbatim: value).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
        }
        .accessibilityHidden(true)
    }

    // MARK: What is hidden

    private var hiding: some View {
        let limit = book.readLimit(pair, in: area)
        return Menu {
            ForEach(AccessHide.allCases, id: \.self) { kind in
                Toggle(AccessWords.hide(kind), isOn: hides(kind)).disabled(limit?.hide.contains(kind) == true)
            }
        } label: {
            choice("Hides", AccessWords.hiddenShort(level.hide))
        }
        .menuActionDismissBehavior(.disabled)
        .disabled(level.see == 0)
        .accessibilityLabel("Hides")
        .accessibilityValue(level.hide.isEmpty ? "Nothing" : AccessWords.hidden(level.hide))
    }

    private func hides(_ kind: AccessHide) -> Binding<Bool> {
        Binding(
            get: { level.hide.contains(kind) },
            set: { isHidden in
                var hide = level.hide
                if isHidden { hide.insert(kind) } else { hide.remove(kind) }
                edit(book.reading(level.see, hiding: hide, for: pair, in: area))
            })
    }

    // MARK: When a model is asked

    private var asked: some View {
        let limit = book.whenLimit(pair, in: area)
        let now = level.when ?? .fails
        return VStack(alignment: .leading, spacing: 4) {
            Menu {
                ForEach(AccessWhen.allCases, id: \.self) { when in
                    Toggle(AccessWords.when(when), isOn: Binding(
                        get: { now == when }, set: { _ in edit(book.asking(when, for: pair, in: area)) }))
                        .disabled(!limit.choices.contains(when))
                }
            } label: {
                choice("Asked", Self.short(now))
            }
            .accessibilityLabel("When it is asked")
            .accessibilityValue(AccessWords.when(now))
            if let why = limit.why { Text(verbatim: why).modifier(Aside()) }
        }
    }

    private static func short(_ when: AccessWhen) -> String {
        switch when {
        case .fails: "If your Mac can\u{2019}t"
        case .first: "Before your Mac"
        case .only: "Instead of your Mac"
        }
    }

    // MARK: What may be done

    private var acts: some View {
        VStack(alignment: .leading, spacing: 0) {
            Menu {
                Picker("Changes", selection: Binding(get: { level.act }, set: { edit(book.acting($0, for: pair, in: area)) })) {
                    ForEach(0...max(book.actLimit(pair, in: area), level.act), id: \.self) { act in
                        Text(verbatim: act == 0 ? "Changes nothing" : AccessWords.capital(words(act))).tag(act)
                    }
                }
            } label: {
                choice("Changes", Self.brief(level.act))
            }
            .accessibilityLabel("Changes")
            .accessibilityValue(level.act == 0 ? "Nothing" : words(level.act))
            from(decision.actFrom)
        }
    }

    private func words(_ act: Int) -> String {
        AccessWords.act(party.id, place.area, act, isNamed: book.parts(pair.thing)?.isNamed ?? false)
    }

    private static func brief(_ act: Int) -> String {
        switch act {
        case 0: "Nothing"
        case 1: "Asks first"
        default: "Some without asking"
        }
    }

    private func choice(_ name: String, _ value: String) -> some View {
        RowOrStack(spacing: 12, stackSpacing: 2, spreads: true) {
            Text(verbatim: name).font(.subheadline).foregroundStyle(Palette.muted)
            HStack(spacing: 6) {
                Text(verbatim: value).font(.subheadline.weight(.medium))
                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
            }
            .foregroundStyle(Palette.ink)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    // MARK: Closing, and following the wider rule

    private var isClosable: Bool {
        level.act > 0 || (party.reads && level.see > 0) || (carried && pair.thing == AccessArea.todos.thing && !party.isOnMac)
    }

    @ViewBuilder
    private var buttons: some View {
        let hasRule = book.line(pair) != nil
        if isClosable || hasRule {
            RowOrStack(spacing: 8, stackSpacing: 8) {
                if isClosable {
                    Button(stopTitle) { stop(book.stopping(pair, carried: carried)) }.buttonStyle(.outline)
                }
                if hasRule {
                    Button("Remove rule") { edit(book.without(pair)) }
                        .buttonStyle(.quiet)
                        .accessibilityHint("The next wider rule, or the main dial, decides instead")
                }
            }
        }
    }

    private var stopTitle: String { Self.stopTitle(book, pair.thing, party) }

    /// "Stop all email for Claude": what the button takes away, by name.
    static func stopTitle(_ book: AccessBook, _ thing: String, _ party: AccessParty) -> String {
        switch AccessThing(thing) {
        case .item?: return "Stop this item for \(party.name)"
        case .area(let area)?:
            let name = AccessWords.areas([area])
            if !party.reads { return "Stop \(party.name) changing \(name)" }
            return area == .calendar ? "Stop the whole calendar for \(party.name)" : "Stop all \(name) for \(party.name)"
        case .group?, nil:
            let about = book.about(thing)
            return party.reads
                ? "Stop everything \(about) for \(party.name)" : "Stop \(party.name) changing anything \(about)"
        }
    }
}
