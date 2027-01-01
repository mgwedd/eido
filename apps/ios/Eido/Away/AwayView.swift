import SwiftUI

/// The app without its Mac: the copy on this iPhone, to read, search and write from. It looks like the
/// app it stands in for, and says on every page how old it is.
struct AwayView: View {
    let away: AwayModel

    var body: some View {
        ZStack {
            Palette.background.ignoresSafeArea()
            if let library = away.pocket.library {
                AwayPages(away: away, library: library).transition(.opacity)
            } else {
                AwayClosed(away: away)
            }
        }
        .task(id: away.reason) { await away.follow() }
        // A page was closed after the Mac had come back.
        .onChange(of: away.isInUse) { away.goBackIfFree() }
        .onChange(of: away.mac) { _, mac in
            if mac != .away, away.reason == .macIsAway {
                AccessibilityNotification.Announcement("Your Mac is back").post()
            }
        }
        .demoLinks(away.isDemo)
    }
}

/// The copy after a look at another app, or when there is none: what was open is gone from memory, and
/// the page it was on comes back with it.
private struct AwayClosed: View {
    let away: AwayModel

    private var pocket: Pocket { away.pocket }
    private var opens: Bool { away.canStandIn }

    var body: some View {
        FootedPage(anchor: .center) {
            VStack(spacing: 16) {
                RingMark().padding(.bottom, 8)
                Text(verbatim: words).foregroundStyle(Palette.ink)
                if opens, let made = pocket.builtAt {
                    Text(verbatim: PocketWords.age(made)).foregroundStyle(Palette.muted)
                }
                if let trouble = away.trouble { Text(verbatim: trouble).foregroundStyle(Palette.secondary) }
            }
            .multilineTextAlignment(.center)
        } foot: {
            if opens {
                WorkButton(
                    title: "Open with \(Biometry.here.name)", isWorking: pocket.isBusy, style: .primaryWide,
                    symbol: Biometry.here.symbol
                ) {
                    Task { await away.unlock() }
                }
                .tint(Palette.background)
                .disabled(pocket.isBusy)
            }
            Button("Close", action: away.close).buttonStyle(.outlineWide)
        }
        .demoMark(away.isDemo)
    }

    private var words: String {
        if opens { return "The copy on this iPhone is closed." }
        switch pocket.standing {
        case .off(let end?): return PocketWords.end(end)
        case .off, .asked, .offered: return "There is no copy on this iPhone yet. You ask for one under \(PocketWords.title) in eido."
        case .arriving: return "The copy is still on its way from your Mac."
        case .lost: return PocketWords.lost
        case .on: return pocket.door.flatMap { PocketWords.trouble($0) } ?? "The copy on this iPhone is closed."
        }
    }
}

/// The pages of an open copy.
private struct AwayPages: View {
    let away: AwayModel
    let library: PocketLibrary

    var body: some View {
        // Read here, so that these views are drawn again when it changes from elsewhere.
        let _ = (away.path, away.writing == nil)
        NavigationStack(path: path) {
            AwayHome(away: away, library: library)
                .awayPage(away, library, title: PocketWords.title)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Close", systemImage: "xmark", action: away.close)
                    }
                }
                .navigationDestination(for: AwayPlace.self) { place in page(place) }
        }
        .sheet(item: writing) { AwayWritingView(writing: $0, away: away) }
    }

    /// Closing the copy takes these views away, and that says nothing about where the owner was.
    private var path: Binding<[AwayPlace]> {
        Binding(get: { away.path }, set: { if away.pocket.library != nil { away.path = $0 } })
    }

    private var writing: Binding<AwayWriting?> {
        Binding(get: { away.writing }, set: { if away.pocket.library != nil { away.writing = $0 } })
    }

    @ViewBuilder
    private func page(_ place: AwayPlace) -> some View {
        switch place {
        case .area(let area):
            AwayAreaPage(area: area, away: away, library: library)
                .awayPage(away, library, title: PocketWords.name(area))
        case .thing(let thing):
            AwayThingPage(thing: thing, away: away, library: library)
                .awayPage(away, library, title: AwayThingPage.title(thing.area))
        case .waiting:
            AwayWaitingPage(away: away, library: library).awayPage(away, library, title: "Waiting when you left")
        case .decide(let intent):
            AwayDecidePage(intent: intent, away: away, library: library).awayPage(away, library, title: "Waiting when you left")
        case .outbox:
            AwayOutboxPage(away: away).awayPage(away, library, title: "What you wrote here")
        }
    }
}

private extension View {
    /// What every page of the copy has: its name, how old it is, and whether the Mac is back.
    func awayPage(_ away: AwayModel, _ library: PocketLibrary, title: String) -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(Palette.background)
            .safeAreaInset(edge: .top, spacing: 0) { AwayLine(away: away, contents: library.contents) }
            .demoMark(away.isDemo)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
    }
}

/// How old the copy is, on every page. When the Mac has come back it says so, with the way there.
struct AwayLine: View {
    let away: AwayModel
    let contents: PocketLibrary.Contents

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Told anew each minute: this morning becomes yesterday.
            TimelineView(.everyMinute) { context in
                Text(verbatim: words(at: context.date))
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    // The card in the chat under the copy says an age too, so the tests ask for this line by name.
                    .accessibilityIdentifier("copy-age")
            }
            if away.reason == .macIsAway, away.mac != .away { back }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .background(Palette.background)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true) }
    }

    private func words(at now: Date) -> String {
        let age = contents.builtAt.map { PocketWords.age($0, now: now) }
        let mac = away.reason == .macIsAway && away.mac == .away ? "Can't reach your Mac" : nil
        return [age, mac].compactMap { $0 }.joined(separator: " \u{00B7} ")
    }

    private var back: some View {
        RowOrStack(stackSpacing: 6, spreads: true) {
            HStack(spacing: 10) {
                StateDot(state: .done)
                Text("Your Mac is back").foregroundStyle(Palette.ink)
            }
            .accessibilityElement(children: .combine)
            if away.mac == .locked {
                Button("Unlock eido", systemImage: Biometry.here.symbol) { Task { await away.signIn() } }
                    .buttonStyle(.outline)
            } else {
                Button("Go back to eido", action: away.close).buttonStyle(.outline)
            }
        }
    }
}

/// Something read from the open copy. A newer copy reads it again, and what was there stays until then.
struct AwayReading<Value: Sendable, Content: View>: View {
    let library: PocketLibrary
    /// What is read. Another one is read anew.
    let what: String
    /// The room around the wait and a problem, where the content brings its own.
    var inset: CGFloat = 0
    let read: @MainActor (PocketLibrary) async throws -> Value
    @ViewBuilder let content: (Value) -> Content
    @State private var value: Value?
    @State private var hasFailed = false

    private struct Key: Equatable {
        let library: ObjectIdentifier
        let what: String
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let value {
                content(value)
            } else if hasFailed {
                ProblemNote(text: "This can't be read from the copy now.", detail: "The next visit to your Mac brings it again.")
                    .padding(inset)
            } else {
                LoadingNote(isSlow: false).padding(inset)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: Key(library: ObjectIdentifier(library), what: what)) {
            do {
                value = try await read(library)
                hasFailed = false
            } catch PocketError.closed {
                // A newer copy took its place and is read instead.
            } catch {
                if !Task.isCancelled { hasFailed = true }
            }
        }
    }
}
