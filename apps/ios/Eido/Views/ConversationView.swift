import SwiftUI

struct ConversationView: View {
    let conversationId: String
    let core: CoreClient

    private enum Load {
        case loading
        case loaded(Conversation)
        case failed(offline: Bool)
    }

    @State private var load = Load.loading

    var body: some View {
        Group {
            switch load {
            case .loading:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .loaded(let conversation):
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        ForEach(conversation.turns, id: \.id) { turn in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(Self.role(turn.role)).font(.caption).foregroundStyle(.secondary)
                                Text(turn.text)
                                if let readers = AskPresentation.readers(of: turn) {
                                    ReadersLine(text: readers)
                                }
                            }
                        }
                    }
                    .padding()
                }
            case .failed(let offline):
                VStack(spacing: 12) {
                    Text(offline ? "This conversation needs a connection to the Mac." : "This conversation could not be loaded.")
                        .foregroundStyle(.red)
                    Button("Retry") { Task { await fetch() } }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle("Conversation")
        .navigationBarTitleDisplayMode(.inline)
        .task { await fetch() }
    }

    private func fetch() async {
        load = .loading
        do {
            load = .loaded(try await core.conversation(id: conversationId))
        } catch is CancellationError {
            return
        } catch APIError.unreachable {
            load = .failed(offline: true)
        } catch {
            load = .failed(offline: false)
        }
    }

    static func role(_ role: Conversation.Turn.Role) -> String {
        switch role {
        case .user: "You"
        case .assistant: "Eido"
        case .summary: "Summary"
        }
    }
}
