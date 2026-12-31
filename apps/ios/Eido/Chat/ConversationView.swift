import SwiftUI

/// What reading one past chat gives.
enum PastChatRead: Equatable, Sendable {
    /// Core keeps no chat with this id.
    case gone
    /// `about` names the chat and says whether it can go on. Nil when the list did not hold it.
    case found(Conversation, about: PastChat?)

    static func read(_ id: String, core: CoreClient) async throws -> PastChatRead {
        let conversation: Conversation
        do {
            conversation = try await core.conversation(id: id)
        } catch APIError.http(let status, _) where status == 404 {
            return .gone
        }
        let recent = try await core.pastChats(offset: 0, limit: 100)
        return .found(conversation, about: recent.items.first { $0.id == id })
    }

    /// The last `limit` turns, and how many came before them.
    static func latest(_ turns: [Conversation.Turn], limit: Int) -> (turns: [Conversation.Turn], earlier: Int) {
        let shown = Array(turns.suffix(limit))
        return (shown, turns.count - shown.count)
    }
}

/// One past chat, to read and to go on with.
struct ConversationView: View {
    let session: Session
    let id: String
    @State private var loader: Loader<PastChatRead>
    @State private var limit = 40

    init(session: Session, id: String) {
        self.session = session
        self.id = id
        let core = session.core
        _loader = State(initialValue: session.loader { try await PastChatRead.read(id, core: core) })
    }

    var body: some View {
        Loaded(loader: loader) { read in
            switch read {
            case .gone: EmptyNote(text: "eido no longer has this chat.")
            case .found(let conversation, let about): turns(of: conversation, about: about)
            }
        }
        .reads(loader, in: session)
        .thingTitle(title)
    }

    private var title: String? {
        guard case .found(_, let about) = loader.value else { return nil }
        return about.map(PastChatText.title) ?? "Past chat"
    }

    private func turns(of conversation: Conversation, about: PastChat?) -> some View {
        let latest = PastChatRead.latest(conversation.turns, limit: limit)
        return VStack(alignment: .leading, spacing: 18) {
            if latest.earlier > 0 {
                Button("Show earlier") { limit += 40 }.buttonStyle(.outline)
            }
            ForEach(latest.turns, id: \.id) { TurnView(turn: $0, session: session) }
            if about?.archived == true {
                Text("Its documents were put away, so this chat can only be read.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            } else {
                continueButton(conversation)
            }
        }
    }

    @ViewBuilder
    private func continueButton(_ conversation: Conversation) -> some View {
        Button("Continue this chat") {
            if session.ask.resume(conversation) { session.chat.full = nil }
        }
        .buttonStyle(.primary)
        .disabled(session.ask.isPending)
        if session.ask.isPending {
            Text("eido is still answering another question.").font(.subheadline).foregroundStyle(Palette.muted)
        }
    }
}

private struct TurnView: View {
    let turn: Conversation.Turn
    let session: Session

    var body: some View {
        switch turn.role {
        case .user:
            MyMessage(text: turn.text)
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                text
                if let readers = AskPresentation.readers(of: turn) { ReadersLine(text: readers) }
            }
        case .summary:
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: "Summary of what came before")
                text
            }
        }
    }

    private var text: some View {
        AnswerText(turn.text, session: session)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
