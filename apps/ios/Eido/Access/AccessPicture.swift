import SwiftUI

/// How much gets through, as a ring that closes as more does, around what or whom it is about.
struct AccessRing: View {
    let level: AccessLevel
    let symbol: String
    @ScaledMetric private var size: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(level: AccessLevel, symbol: String, size: CGFloat = 32) {
        self.level = level
        self.symbol = symbol
        _size = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    var body: some View {
        ZStack {
            Circle().fill(Palette.background)
            Circle().stroke(Palette.controlBorder, lineWidth: 3)
            Circle()
                .trim(from: 0, to: CGFloat(level.see) / 100)
                .stroke(Palette.ink, style: StrokeStyle(lineWidth: 3))
                .rotationEffect(.degrees(-90))
            Image(systemName: symbol)
                .font(.system(size: size * 0.4, weight: .medium))
                .foregroundStyle(level.see > 0 || level.act > 0 ? Palette.ink : Palette.muted)
        }
        .padding(1.5)
        .frame(width: size, height: size)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: level.see)
        .accessibilityHidden(true)
    }
}

/// What may be done: no dot filled for nothing, one when it asks first, two when some of it runs
/// without asking.
struct AccessDots: View {
    let act: Int
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 7

    var body: some View {
        HStack(spacing: size * 0.6) {
            ForEach(1..<3, id: \.self) { step in
                Circle()
                    .strokeBorder(Palette.muted, lineWidth: 1)
                    .background { if step <= act { Circle().fill(Palette.ink) } }
                    .frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

/// A line with a few places on it, one of them chosen: the main dial, and how much one party sees.
/// To VoiceOver it is one control that goes up and down.
struct AccessTrack: View {
    let label: String
    /// The chosen place in words.
    let value: String
    let count: Int
    let at: Int
    /// The place in force, while another is chosen.
    var was: Int?
    /// The last place that can be chosen.
    var most: Int?
    /// Nil for a picture of it.
    var turn: ((Int) -> Void)?

    private var last: Int { min(most ?? count - 1, count - 1) }

    var body: some View {
        if let turn {
            HStack(spacing: 0) {
                ForEach(0..<count, id: \.self) { index in
                    Button { turn(index) } label: { place(index) }
                        .buttonStyle(.plain)
                        .disabled(index > last)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityValue(value)
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: if at < last { turn(at + 1) }
                case .decrement: if at > 0 { turn(at - 1) }
                @unknown default: break
                }
            }
        } else {
            HStack(spacing: 0) { ForEach(0..<count, id: \.self) { index in place(index) } }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label)
                .accessibilityValue(value)
        }
    }

    private func place(_ index: Int) -> some View {
        ZStack {
            HStack(spacing: 0) {
                run(isDrawn: index > 0, isPassed: index <= at)
                run(isDrawn: index < count - 1, isPassed: index < at)
            }
            if index == at {
                Circle().fill(Palette.ink).frame(width: 20, height: 20)
            } else if index == was {
                Circle().fill(Palette.background).frame(width: 16, height: 16)
                Circle().strokeBorder(Palette.ink, lineWidth: 2).frame(width: 16, height: 16)
            } else {
                Circle().fill(index < at ? Palette.ink : Palette.line).frame(width: 8, height: 8)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44)
        .opacity(index > last ? 0.35 : 1)
        .contentShape(Rectangle())
    }

    private func run(isDrawn: Bool, isPassed: Bool) -> some View {
        Rectangle()
            .fill(isDrawn ? (isPassed ? Palette.ink : Palette.controlBorder) : Color.clear)
            .frame(height: 3)
    }
}

/// Where everyone starts: the main dial, with its name and what it says.
struct AccessDialView: View {
    let book: AccessBook
    /// The dial in force.
    let was: Int
    var turn: ((Int) -> Void)?

    var body: some View {
        if let stop = book.dialStop, let stops = AccessDial.edition(book.edition) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: stop.name).font(.title3.weight(.semibold)).foregroundStyle(Palette.ink)
                Text(verbatim: stop.says).font(.subheadline).foregroundStyle(Palette.muted)
                AccessTrack(
                    label: "Main dial", value: "\(stop.name). \(stop.says) \(book.dial + 1) of \(stops.count)",
                    count: stops.count, at: book.dial, was: was == book.dial ? nil : was, turn: turn)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The parts of the owner's life, each with a ring for what leaves the Mac. A tap starts from it.
struct AccessAreas: View {
    let book: AccessBook
    let chosen: String
    let choose: (AccessArea) -> Void
    @ScaledMetric(relativeTo: .footnote) private var narrowest: CGFloat = 88

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: narrowest), spacing: 8)], spacing: 8) {
            ForEach(AccessArea.allCases, id: \.self) { area in tile(area) }
        }
    }

    private func tile(_ area: AccessArea) -> some View {
        let most = Self.outermost(book, area)
        let isChosen = chosen == area.thing
        return Button { choose(area) } label: {
            VStack(spacing: 6) {
                AccessRing(level: most.level, symbol: AccessWords.symbol(area), size: 42)
                Text(verbatim: AccessWords.area(area)).font(.footnote).foregroundStyle(Palette.ink)
                AccessDots(act: most.level.act)
            }
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity)
            .background(isChosen ? Palette.well : Color.clear, in: RoundedRectangle(cornerRadius: 12))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(AccessWords.area(area))
        .accessibilityValue("\(most.party.name): \(AccessWords.short(most.level, area, reads: true))")
        .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
    }

    /// The party outside the Mac that gets the most of an area, and what it gets.
    static func outermost(_ book: AccessBook, _ area: AccessArea) -> (party: AccessParty, level: AccessLevel) {
        var found: (party: AccessParty, level: AccessLevel)?
        for party in AccessParty.all(in: book) where !party.isOnMac {
            let level = book.decision(AccessPair(thing: area.thing, party: party.id), in: area).level
            if let best = found, (level.see, level.act) <= (best.level.see, best.level.act) { continue }
            found = (party: party, level: level)
        }
        return found ?? (party: AccessParty.known[0], level: .nothing)
    }
}

/// One thing, and a line from it to each party: a ring for how much it sees, dots for what it may do.
/// A party that gets nothing has no line to it.
struct AccessParties<Detail: View>: View {
    let book: AccessBook
    let thing: String
    let area: AccessArea
    /// The party whose rule is open.
    let opened: String?
    let look: (AccessArea) -> Void
    let open: (String) -> Void
    @ViewBuilder let detail: (AccessParty) -> Detail

    private struct Row: Identifiable {
        let party: AccessParty
        let level: AccessLevel
        var id: String { party.id }
        var gets: Bool { level.act > 0 || (party.reads && level.see > 0) }
    }

    private var place: AccessPlace { book.place(thing, in: area) }

    private var rows: [Row] {
        Self.drawn(book, opened: opened).map { Row(party: $0, level: book.decision(at: place, for: $0.id).level) }
    }

    /// An AI model is drawn once a rule or the dial gives it something, or its rule is open: five that
    /// get nothing would only be in the way.
    static func drawn(_ book: AccessBook, opened: String?) -> [AccessParty] {
        AccessParty.all(in: book).filter { party in
            !party.isModel || party.id == opened || book.lines.contains { $0.party == party.id }
                || AccessArea.allCases.contains { AccessDial.start(book, $0, party.id).see > 0 }
        }
    }

    var body: some View {
        let rows = self.rows
        VStack(alignment: .leading, spacing: 0) {
            FlowRow(above: nil, below: rows.contains(where: \.gets) ? .done : nil) {
                FlowNode(symbol: symbol)
            } content: {
                heading
            }
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                FlowRow(
                    above: rows[index...].contains(where: \.gets) ? .done : nil,
                    below: rows[(index + 1)...].contains(where: \.gets) ? .done : nil
                ) {
                    AccessRing(level: row.level, symbol: AccessWords.symbol(row.party))
                } content: {
                    VStack(alignment: .leading, spacing: 10) {
                        button(row)
                        if opened == row.id { detail(row.party) }
                    }
                }
            }
        }
    }

    private var symbol: String {
        guard let parts = book.parts(thing) else { return AccessWords.symbol(area) }
        if parts.item != nil { return "asterisk" }
        if parts.topic != nil { return parts.who == nil ? "number" : "line.3.horizontal.decrease" }
        switch parts.who?.kind {
        case .person?: return "person"
        case .company?: return "building.2"
        case .sender?: return "person.2"
        default: return AccessWords.symbol(parts.area ?? area)
        }
    }

    private var heading: some View {
        let areas = book.parts(thing)?.areas ?? []
        return RowOrStack(spacing: 8, stackSpacing: 0) {
            HStack(spacing: 0) {
                Text(verbatim: book.name(thing))
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                Tip(about: "How to read this",
                    text: "A ring closes as more gets through. The dots are what may be changed: none, one when it asks you first, two when some of it runs without asking.")
            }
            if areas.count > 1 {
                Picker("Where", selection: Binding(get: { place.area }, set: { look($0) })) {
                    ForEach(areas, id: \.self) { Text(verbatim: AccessWords.area($0)).tag($0) }
                }
                .pickerStyle(.menu)
                .tint(Palette.ink)
                .frame(minHeight: 44)
            }
        }
    }

    private func button(_ row: Row) -> some View {
        let words = AccessWords.short(row.level, place.area, reads: row.party.reads)
        let isOpen = opened == row.id
        return Button { open(row.id) } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: row.party.name).foregroundStyle(Palette.ink)
                    Text(verbatim: words).font(.subheadline).foregroundStyle(row.gets ? Palette.secondary : Palette.muted)
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                AccessDots(act: row.level.act)
                Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.muted)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(row.party.name), \(row.party.isOnMac ? "on your Mac" : "outside your Mac")")
        .accessibilityValue("\(words)\(isOpen ? ", open" : "")")
        .accessibilityHint("Opens the rule")
        .accessibilityAddTraits(.isButton)
    }
}
