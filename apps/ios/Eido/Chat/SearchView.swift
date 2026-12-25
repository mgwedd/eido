import SwiftUI

/// What the search in past chats found.
struct SearchView: View {
    let search: SearchModel
    /// The names of the chats that are known, by id.
    let titles: [String: String]
    let open: (String) -> Void

    var body: some View {
        switch search.state {
        case .idle:
            EmptyView()
        case .loading:
            WaitNote()
        case .empty:
            EmptyNote(text: "No past chat matches.")
        case .failed(let offline):
            ProblemNote(
                text: offline ? LoadProblem.offline.message : "The search did not work.",
                action: ("Try again", { search.retry() }))
        case .results(let hits):
            ThingRows {
                ForEach(hits.indices, id: \.self) { index in
                    HitRow(hit: hits[index], title: titles[hits[index].conversationId], open: open)
                }
            }
        }
    }
}

private struct HitRow: View {
    let hit: ConversationSearchResponse.Hit
    let title: String?
    let open: (String) -> Void

    private var caption: String {
        [title, hit.kind == .digest ? "Summary" : nil].compactMap { $0 }.joined(separator: ", ")
    }

    var body: some View {
        Button { open(hit.conversationId) } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(AskPresentation.highlighted(snippet: hit.snippet)).foregroundStyle(Palette.ink)
                    if !caption.isEmpty {
                        Text(verbatim: caption).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 8)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
    }
}
