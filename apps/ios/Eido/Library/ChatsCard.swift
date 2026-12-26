import SwiftUI

/// Past chats: the list, the search in what was said, or one of them to read.
struct ChatsCard: View {
    let session: Session
    let search: String?
    let conversation: String?
    let size: ThingSize

    var body: some View {
        if let conversation {
            ConversationView(session: session, id: conversation)
        } else {
            PastChatsList(session: session, search: search, size: size)
        }
    }
}

private struct PastChatsList: View {
    let session: Session
    let size: ThingSize
    /// What to search for when the card opens.
    let firstSearch: String?
    @State private var search: SearchModel
    @State private var chats: PagedList<PastChat>
    @State private var hasStarted = false

    init(session: Session, search: String?, size: ThingSize) {
        self.session = session
        self.size = size
        firstSearch = search
        let core = session.core
        _search = State(initialValue: SearchModel(core: core, onRefused: session.refused))
        _chats = State(initialValue: PagedList(pageSize: 20, longestPage: 100, onRefused: session.refused) { offset, limit in
            try await core.pastChats(offset: offset, limit: limit)
        })
    }

    var body: some View {
        @Bindable var search = search
        VStack(alignment: .leading, spacing: 14) {
            LibrarySearchField(prompt: "Search past chats", text: $search.query)
            if search.state == .idle {
                Loaded(loader: chats.loader) { _ in rows }
            } else {
                SearchView(search: search, titles: titles, open: { open($0) })
            }
        }
        .task(id: session.revision) { await chats.refresh() }
        .onAppear {
            guard !hasStarted else { return }
            hasStarted = true
            if let firstSearch { self.search.query = firstSearch }
        }
    }

    private var titles: [String: String] {
        Dictionary(chats.items.map { ($0.id, PastChatText.title($0)) }, uniquingKeysWith: { first, _ in first })
    }

    @ViewBuilder
    private var rows: some View {
        if chats.items.isEmpty {
            EmptyNote(text: "No past chats yet.")
        } else {
            ThingRows {
                ForEach(chats.rows(at: size)) { chat in
                    ThingRow(
                        title: PastChatText.title(chat), detail: PastChatText.detail(chat), opens: true,
                        action: { open(chat.id) }
                    ) {
                        Image(systemName: "bubble.left").foregroundStyle(Palette.muted)
                    }
                }
            }
            MoreRows(list: chats, size: size) { session.chat.show(ThingRef(.chats)) }
        }
    }

    private func open(_ id: String) { session.chat.show(ThingRef(.chats, ["conversation": id])) }
}
