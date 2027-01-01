import Foundation
import Observation
import SwiftUI

/// A search through the open copy, with what it has found so far.
@MainActor
@Observable
final class AwaySearch {
    private(set) var hits: [PocketHit] = []
    private(set) var searched = 0
    private(set) var total = 0
    /// Parts that are still to come from the Mac.
    private(set) var missing = 0
    /// There are more than a list can show.
    private(set) var isCut = false
    private(set) var isDone = false
    private(set) var hasFailed = false

    /// Looks for `typed`, and gives what each month holds as it is known. Another call starts over, and the
    /// task that called stops it when it is cancelled.
    func run(_ typed: String, areas: Set<PocketArea>?, in library: PocketLibrary) async {
        var fresh: [PocketHit] = []
        isDone = false
        hasFailed = false
        searched = 0
        total = 0
        missing = 0
        isCut = false
        do {
            for try await found in library.search(typed, in: areas) {
                try Task.checkCancellation()
                fresh += found.hits
                // What an earlier word had found stays until there is something in its place.
                hits = fresh
                searched = found.searched
                total = found.total
                missing = found.missing
                isCut = found.isCut
            }
            try Task.checkCancellation()
            hits = fresh
            isDone = true
        } catch is CancellationError {
            // Another word was typed.
        } catch PocketError.closed {
            // A newer copy took its place, and is searched instead.
        } catch {
            hasFailed = true
        }
    }

    /// What VoiceOver says once it is over.
    var said: String {
        hits.isEmpty ? "Nothing found" : hits.count == 1 ? "1 thing found" : "\(hits.count) things found"
    }
}

/// What a search finds, as it finds it.
struct AwayResults: View {
    let typed: String
    /// Nil for all of the copy.
    let areas: Set<PocketArea>?
    let library: PocketLibrary
    let open: (AwayThing) -> Void
    @State private var search = AwaySearch()

    private struct Key: Equatable {
        let typed: String
        let library: ObjectIdentifier
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(search.hits) { hit in
                AwayHitRow(hit: hit, open: open)
                Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
            }
            foot.padding(.vertical, 10)
        }
        .task(id: Key(typed: typed, library: ObjectIdentifier(library))) {
            // A word is typed a letter at a time.
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            await search.run(typed, areas: areas, in: library)
            guard !Task.isCancelled, search.isDone else { return }
            AccessibilityNotification.Announcement(search.said).post()
        }
    }

    @ViewBuilder
    private var foot: some View {
        VStack(alignment: .leading, spacing: 8) {
            if search.hasFailed {
                ProblemNote(text: "The search did not go through.", detail: "Try again when your Mac is there.")
            } else if search.isCut {
                Text("There is more than fits here. Add a word.").modifier(Aside())
            } else if !search.isDone {
                ProgressView(value: Double(search.searched), total: Double(max(search.total, 1)))
                    .tint(Palette.line)
                    .accessibilityLabel("Searching")
            } else if search.hits.isEmpty {
                EmptyNote(text: "Nothing in the copy matches.")
            }
            if search.isDone, search.missing > 0 { Text(verbatim: PocketWords.missing).modifier(Aside()) }
        }
    }
}

private struct AwayHitRow: View {
    let hit: PocketHit
    let open: (AwayThing) -> Void

    var body: some View {
        let words = AwayRowWords(hit.row)
        Button { open(AwayThing(hit.row)) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                AwaySymbol(name: PocketWords.symbol(hit.row.area))
                VStack(alignment: .leading, spacing: 2) {
                    AddressText(words.title, keepsParts: true).foregroundStyle(Palette.ink)
                    Text(PocketText.excerpt(hit.excerpt)).font(.subheadline).foregroundStyle(Palette.secondary).lineLimit(3)
                    if let detail = words.detail, hit.row.area != .texts {
                        AddressText(detail, keepsParts: true).font(.subheadline).foregroundStyle(Palette.muted)
                    } else if let day = AwayRowWords.day(hit.row) {
                        Text(verbatim: day).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 10)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
    }
}
