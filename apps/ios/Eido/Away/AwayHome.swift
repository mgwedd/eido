import SwiftUI

/// The first page of the copy: what waits, what is on today, and the parts of the owner's life to look
/// through, over a box that searches all of it.
struct AwayHome: View {
    @Bindable var away: AwayModel
    let library: PocketLibrary
    @FocusState private var isTyping: Bool

    private var isSearching: Bool { !away.search.trimmingCharacters(in: .whitespaces).isEmpty }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if isSearching {
                    AwayResults(typed: away.search, areas: nil, library: library) { away.path.append(.thing($0)) }
                } else {
                    cards
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) { dock }
    }

    @ViewBuilder
    private var cards: some View {
        if away.pocket.outbox.count > 0 {
            AwayCard(title: "What you wrote here") {
                OutboxSummary(outbox: away.pocket.outbox) { away.path.append(.outbox) }
            }
        }
        AwayReading(library: library, what: "waiting", read: { try await $0.waiting() }) { list in
            AwayWaitingCard(list: list, away: away)
        }
        AwayTodayCard(away: away, library: library)
        AwayCard(title: "Look through") { areas }
        if away.isDemo, away.reason == .macIsAway {
            VStack(alignment: .leading, spacing: 10) {
                Text("In the demo your Mac is only made to look away.").foregroundStyle(Palette.secondary)
                Button("Bring your Mac back") { Task { await away.bringBack() } }.buttonStyle(.outline)
            }
            .padding(.vertical, 8)
        }
    }

    private var areas: some View {
        let held = library.contents.areas
        let known = PocketWords.areas.compactMap { area in held.first { $0.area == area } }
        return VStack(alignment: .leading, spacing: 10) {
            ThingRows {
                ForEach(known + held.filter { !PocketWords.areas.contains($0.area) }) { area in
                    ThingRow(
                        title: PocketWords.name(area.area), detail: PocketWords.holds(area), opens: true,
                        action: { away.path.append(.area(area.area)) }
                    ) {
                        AwaySymbol(name: PocketWords.symbol(area.area))
                    }
                }
            }
            if held.isEmpty { EmptyNote(text: "Nothing is in it. Your rules decide what comes along.") }
            if away.pocket.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()) }
        }
    }

    // MARK: - The bars

    private var dock: some View {
        VStack(spacing: 4) {
            // The keyboard leaves little room, and what is being typed is no shortcut.
            if !isSearching, !isTyping { chips.transition(.opacity) }
            LibrarySearchField(prompt: "Search the copy", text: $away.search)
                .focused($isTyping)
                .padding(.horizontal, 16)
        }
        .padding(.top, isTyping ? 8 : 4)
        .padding(.bottom, 8)
        .background(Palette.background)
        .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true) }
        .settles(on: isTyping)
    }

    private var chips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                Chip(title: "New email", symbol: "envelope") { away.writing = AwayWriting(.email) }
                Chip(title: "New to-do", symbol: "checklist") { away.writing = AwayWriting(.todo) }
                Chip(title: "New event", symbol: "calendar") { away.writing = AwayWriting(.event) }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel("Write something")
    }
}

/// A part of the first page, framed as the cards in the chat are.
struct AwayCard<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 18))
        .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(Palette.border) }
    }
}

/// The mark at the start of a row, for what the words beside it say.
struct AwaySymbol: View {
    let name: String
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 26

    var body: some View {
        Image(systemName: name).foregroundStyle(Palette.muted).frame(width: width).accessibilityHidden(true)
    }
}

/// How many things are in the outbox, and that they are closed or need a look.
struct OutboxSummary: View {
    let outbox: PocketOutbox
    let open: () -> Void

    var body: some View {
        ThingRow(
            title: title, detail: detail, detailColor: needs ? Palette.waiting : Palette.muted, opens: true, action: open
        ) {
            StateDot(state: outbox.isLost ? .stopped : needs || outbox.pending > 0 ? .waiting : .done)
        }
    }

    private var needs: Bool { outbox.entries.contains(where: \.needsLook) }

    private var title: String {
        if outbox.isLost { return "It can't be opened any more" }
        if outbox.pending > 0 { return outbox.pending == 1 ? "1 thing to send" : "\(outbox.pending) things to send" }
        return outbox.count == 1 ? "1 thing, answered" : "\(outbox.count) things, answered"
    }

    private var detail: String? {
        if outbox.isLost { return nil }
        if outbox.isSending { return "On its way" }
        if needs { return "Something needs a look" }
        return outbox.isOpen ? nil : "Closed until \(Biometry.here.name)"
    }
}

/// What of today the first page shows.
enum AwayToday {
    /// So many events and so many to-dos. The rest is a tap away.
    static let most = 4

    /// Without what is over.
    static func ahead(_ events: [PocketRow], at now: Date) -> [PocketRow] {
        events.filter { row in row.isAllDay || (row.ends ?? row.date).map { $0 >= now } ?? true }
    }
}

/// What is on today and what is due, from the copy.
private struct AwayTodayCard: View {
    let away: AwayModel
    let library: PocketLibrary

    private struct Day: Equatable, Sendable {
        let events: PocketRows
        let todos: PocketRows
    }

    private var holdsDays: Bool {
        library.contents.areas.contains { $0.area == .calendar || $0.area == .todos }
    }

    var body: some View {
        if holdsDays {
            AwayCard(title: "Today") {
                AwayReading(library: library, what: "today", read: { try await Self.day(in: $0) }) { day in
                    content(day)
                }
            }
        }
    }

    private static func day(in library: PocketLibrary) async throws -> Day {
        let calendar = Calendar.current
        let start = calendar.startOfDay(for: Date())
        let end = calendar.date(byAdding: .day, value: 1, to: start) ?? start
        var todos = try await library.openTodos()
        todos.rows = todos.rows.filter { $0.due.map { $0 < end } ?? false }
        return Day(events: try await library.events(from: start, to: end), todos: todos)
    }

    @ViewBuilder
    private func content(_ day: Day) -> some View {
        // What is over by now is in the calendar.
        let ahead = AwayToday.ahead(day.events.rows, at: Date())
        let events = ahead.prefix(AwayToday.most), todos = day.todos.rows.prefix(AwayToday.most)
        if events.isEmpty, todos.isEmpty {
            EmptyNote(text: "Nothing more in the copy is for today.", isDone: true)
        } else {
            ThingRows {
                ForEach(events) { AwayRow(row: $0, showsDay: false, open: open) }
                ForEach(todos) { AwayRow(row: $0, showsDay: false, open: open) }
            }
        }
        if ahead.count > events.count {
            Button("Show all \(ahead.count) events") { away.path.append(.area(.calendar)) }.buttonStyle(.outline)
        }
        if day.todos.rows.count > todos.count {
            Button("Show all \(day.todos.rows.count) to-dos") { away.path.append(.area(.todos)) }.buttonStyle(.outline)
        }
        if day.events.missing + day.todos.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()) }
    }

    private func open(_ thing: AwayThing) { away.path.append(.thing(thing)) }
}
