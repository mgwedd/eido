import SwiftUI

/// One part of the owner's life in the copy: its months, its days or its open to-dos, with a search of
/// its own.
struct AwayAreaPage: View {
    let area: PocketArea
    let away: AwayModel
    let library: PocketLibrary
    @State private var search = ""

    private var isSearching: Bool { !search.trimmingCharacters(in: .whitespaces).isEmpty }
    private var held: PocketManifest.Area? { library.contents.areas.first { $0.area == area } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if isSearching {
                    AwayResults(typed: search, areas: [area], library: library, open: open)
                } else {
                    if held?.leavesSomeOut == true {
                        HStack(spacing: 2) {
                            Text(verbatim: PocketWords.leftOut).font(.subheadline).foregroundStyle(Palette.muted)
                            Tip(about: "About what stays on your Mac",
                                text: "Who gets what, in eido, says what comes along to this iPhone. Passwords and sign-in codes never do.")
                        }
                    }
                    lists
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            LibrarySearchField(prompt: "Search \(PocketWords.name(area).lowercased())", text: $search)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(Palette.background)
        }
    }

    @ViewBuilder
    private var lists: some View {
        switch area {
        case .calendar: AwayDays(library: library, open: open)
        case .todos: AwayTodos(library: library, open: open)
        default: AwayMonths(area: area, library: library, open: open)
        }
    }

    private func open(_ thing: AwayThing) { away.path.append(.thing(thing)) }
}

/// A list month by month, newest first. The next month is read when it is asked for.
struct AwayMonths: View {
    let area: PocketArea
    let library: PocketLibrary
    /// Only these. Nil for all.
    var isWanted: ((PocketRow) -> Bool)?
    let open: (AwayThing) -> Void
    @State private var asked = 0

    /// A first page shorter than this takes the next month along.
    private static let least = 12

    var body: some View {
        let months = library.months(of: area)
        let shown = Self.opening(months.map(\.items)) + asked
        // Only the rows of a month are lazy. A lazy stack in a lazy stack measures both again and again while
        // it scrolls back, and the months shown are few.
        VStack(alignment: .leading, spacing: 14) {
            ForEach(months.prefix(shown)) { month in
                PartTitle(text: PocketWords.month(month.month)).padding(.top, 6)
                AwayReading(
                    library: library, what: "\(area.rawValue)/\(month.month)",
                    read: { try await $0.rows(of: area, in: month.month) }
                ) { found in
                    AwayRows(found: found, isWanted: isWanted, open: open)
                }
            }
            if months.isEmpty { EmptyNote(text: "Nothing of this is in the copy.") }
            if shown < months.count {
                Button("Show \(PocketWords.month(months[shown].month))") { asked += 1 }.buttonStyle(.outline)
            }
        }
    }

    /// How many months to start with.
    static func opening(_ items: [Int]) -> Int {
        var sum = 0
        for (index, count) in items.enumerated() {
            sum += count
            if sum >= least { return index + 1 }
        }
        return items.count
    }
}

/// The rows of one month. They are drawn as they come into view, since a month can hold thousands.
private struct AwayRows: View {
    let found: PocketRows
    let isWanted: ((PocketRow) -> Bool)?
    let open: (AwayThing) -> Void

    var body: some View {
        let rows = isWanted.map { found.rows.filter($0) } ?? found.rows
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { row in
                AwayRow(row: row, open: open)
                if row.id != rows.last?.id {
                    Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
                }
            }
            if rows.isEmpty, found.missing == 0 { EmptyNote(text: "Nothing here.") }
            if found.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()).frame(minHeight: 44) }
        }
    }
}

/// The calendar from today on, day by day, with what was before a tap away.
private struct AwayDays: View {
    let library: PocketLibrary
    let open: (AwayThing) -> Void
    /// How many months are shown before and after today.
    @State private var before = 0
    @State private var after = 1

    var body: some View {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let from = calendar.date(byAdding: .month, value: -before, to: today) ?? today
        let to = calendar.date(byAdding: .month, value: after, to: today) ?? today
        VStack(alignment: .leading, spacing: 14) {
            Button("Show the month before") { before += 1 }.buttonStyle(.outline)
            AwayReading(library: library, what: "days \(before) \(after)", read: { try await $0.events(from: from, to: to) }) { found in
                let days = AwayDay.of(found.rows, from: from)
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(days) { day in
                        PartTitle(text: day.title()).padding(.top, 6)
                        ThingRows { ForEach(day.rows) { AwayRow(row: $0, showsDay: false, open: open) } }
                    }
                }
                if days.isEmpty { EmptyNote(text: "Nothing is on in these days.") }
                if found.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()) }
            }
            Button("Show the month after") { after += 1 }.buttonStyle(.outline)
        }
    }
}

/// The events of one day.
struct AwayDay: Identifiable, Equatable, Sendable {
    let start: Date
    var rows: [PocketRow]
    var id: Date { start }

    /// `rows` in the order they come. One that began before `from` and still goes on stands on that day.
    static func of(_ rows: [PocketRow], from: Date, calendar: Calendar = .current) -> [AwayDay] {
        rows.reduce(into: []) { days, row in
            let day = calendar.startOfDay(for: max(row.date ?? from, from))
            if days.last?.start == day {
                days[days.count - 1].rows.append(row)
            } else {
                days.append(AwayDay(start: day, rows: [row]))
            }
        }
    }

    /// "Today", "Tomorrow", "Sat, Jan 2".
    func title(now: Date = Date(), calendar: Calendar = .current, locale: Locale = .current) -> String {
        if calendar.isDate(start, inSameDayAs: now) { return "Today" }
        if let next = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(start, inSameDayAs: next) { return "Tomorrow" }
        let clock = ApprovalClock(now: now, timeZone: calendar.timeZone, locale: locale)
        return clock.shortDay(start, withYear: calendar.component(.year, from: start) != calendar.component(.year, from: now))
    }
}

/// What is to do, and what was done a tap away.
private struct AwayTodos: View {
    let library: PocketLibrary
    let open: (AwayThing) -> Void
    @State private var showsDone = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            AwayReading(library: library, what: "open", read: { try await $0.openTodos() }) { found in
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(found.rows) { row in
                        AwayRow(row: row, open: open)
                        if row.id != found.rows.last?.id {
                            Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
                        }
                    }
                }
                if found.rows.isEmpty { EmptyNote(text: "Nothing is open.", isDone: found.missing == 0) }
                if found.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()) }
            }
            if showsDone {
                AwayMonths(area: .todos, library: library, isWanted: { !$0.isOpen }, open: open)
            } else {
                Button("Show what is done") { showsDone = true }.buttonStyle(.outline)
            }
        }
    }
}
