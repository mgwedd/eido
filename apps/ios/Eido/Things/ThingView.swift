import SwiftUI

/// Where a card is drawn: in the chat, or over it at full size.
enum ThingSize: Equatable { case card, full }

/// The body of one thing. Each reads its own data and draws no title or border of its own.
struct ThingView: View {
    let ref: ThingRef
    let session: Session
    let size: ThingSize

    /// The things that scroll by themselves at full size, some with buttons pinned under the text.
    private static let scrolling: Set<ThingKind> = [.day, .waiting, .done, .access, .clean, .connections]

    private var showsOutbox: Bool { ref.kind == .pocket && ref.params["show"] == "outbox" }

    var body: some View {
        if size == .full, !Self.scrolling.contains(ref.kind), !showsOutbox {
            ScrollView { thing.padding(20) }
        } else {
            thing
        }
    }

    @ViewBuilder
    private var thing: some View {
        switch ref.kind {
        case .day: DayCard(session: session, size: size)
        case .waiting: WaitingCard(session: session, intent: ref.params["intent"], size: size)
        case .bills: BillsCard(session: session, obligation: ref.params["obligation"])
        case .replies: RepliesCard(session: session)
        case .documents: DocumentsCard(
            session: session, entity: ref.params["entity"], search: ref.params["q"], size: size)
        case .document: DocumentCard(session: session, id: ref.params["id"] ?? "")
        case .money: MoneyCard(session: session, account: ref.params["account"], size: size)
        case .done: DoneCard(session: session, intent: ref.params["intent"], run: ref.params["run"], size: size)
        case .chats: ChatsCard(
            session: session, search: ref.params["search"], conversation: ref.params["conversation"], size: size)
        case .access: AccessCard(session: session, params: ref.params, size: size)
        case .clean: CleanCard(session: session, size: size)
        case .names: NamesCard(session: session, size: size)
        case .connections: ConnectionsCard(session: session, connector: ref.params["connector"], size: size)
        case .routines: RoutinesCard(session: session, size: size)
        case .memories: MemoriesCard(session: session, size: size)
        case .you: YouCard(session: session)
        case .devices: DevicesCard(session: session)
        case .pocket: if showsOutbox { PocketOutboxCard() } else { PocketCard(session: session) }
        case .look: LookCard(session: session)
        case .setup: SetupCard(session: session, feature: ref.params["feature"], size: size)
        case .update: UpdateCard(session: session, size: size)
        case .health: HealthCard(session: session)
        case .recovery: RecoveryCard(session: session)
        }
    }
}

/// A live title from inside a card, such as "3 waiting for you".
private struct ThingTitleKey: PreferenceKey {
    static let defaultValue: String? = nil
    static func reduce(value: inout String?, nextValue: () -> String?) { value = nextValue() ?? value }
}

extension View {
    func thingTitle(_ title: String?) -> some View { preference(key: ThingTitleKey.self, value: title) }
}

/// A thing as a card in the chat: its title, a way to open it full size, and a border.
struct ThingCard: View {
    let card: ChatModel.Card
    let session: Session
    /// Where the full screen grows from, and what opens it.
    let zoom: Namespace.ID
    let openFull: () -> Void
    @State private var title: String?
    @AccessibilityFocusState private var titleFocused: Bool

    private var thing: Thing? { Thing.of(card.ref.kind) }
    private var name: String { title ?? thing?.title ?? "Document" }

    var body: some View {
        if card.isFolded {
            Button { session.chat.open(card.ref) } label: {
                Label("\(thing?.title ?? "Document"), earlier", systemImage: "chevron.right")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.press)
        } else {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .firstTextBaseline) {
                    Text(name)
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityFocused($titleFocused)
                    Spacer(minLength: 8)
                    if thing?.opensFull == true { fullSize }
                }
                ThingView(ref: card.ref, session: session, size: .card)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.card, in: RoundedRectangle(cornerRadius: 18))
            .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(Palette.border) }
            .matchedTransitionSource(id: card.ref, in: zoom)
            .onPreferenceChange(ThingTitleKey.self) { [$title] value in $title.wrappedValue = value }
            .onAppear { titleFocused = true }
        }
    }

    /// The mark sits in the card's corner, and what takes the tap reaches past it to the edge.
    private var fullSize: some View {
        Button(action: openFull) {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Palette.muted)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.press)
        .accessibilityLabel("Open full size")
        .padding(.vertical, -10)
        .padding(.trailing, -12)
    }
}

/// A thing over the chat, at full size.
struct ThingScreen: View {
    let ref: ThingRef
    let session: Session
    @State private var title: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ThingView(ref: ref, session: session, size: .full)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .background(Palette.background)
                .demoMark(session.isDemo)
                .solidBar()
                .onPreferenceChange(ThingTitleKey.self) { [$title] value in $title.wrappedValue = value }
                .navigationTitle(title ?? Thing.of(ref.kind)?.title ?? "Document")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Close", systemImage: "xmark") { dismiss() }
                    }
                }
        }
    }
}
