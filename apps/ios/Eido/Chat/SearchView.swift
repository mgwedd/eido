import SwiftUI

struct SearchView: View {
    @State var search: SearchModel
    let core: CoreClient
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            content
                .navigationTitle("Search conversations")
                .navigationBarTitleDisplayMode(.inline)
                .searchable(text: $search.query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search past answers")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
                }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch search.state {
        case .idle:
            ContentUnavailableView("Search past conversations", systemImage: "magnifyingglass")
        case .loading:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .empty:
            ContentUnavailableView.search(text: search.query)
        case .failed(let offline):
            VStack(spacing: 12) {
                Text(offline ? "Search needs a connection to the Mac." : "Search failed. Try again.")
                    .foregroundStyle(Palette.stopped)
                Button("Retry", action: search.retry)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        case .results(let hits):
            List(hits, id: \.snippet) { hit in
                NavigationLink {
                    ConversationView(conversationId: hit.conversationId, core: core)
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(AskPresentation.highlighted(snippet: hit.snippet))
                        Text(hit.kind == .digest ? "Summary" : "Message")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}
