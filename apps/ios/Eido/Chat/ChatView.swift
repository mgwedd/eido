import SwiftUI

/// The front door: one chat, a strip of shortcuts, and one Everything button.
struct ChatView: View {
    let session: Session

    var body: some View {
        @Bindable var chat = session.chat
        VStack(spacing: 0) {
            header
            if session.isDemo { DemoNote() }
            log
            dock
        }
        .background(Palette.background)
        .task {
            await session.ask.restore()
            // The day is the first thing in the chat, under whatever was said before.
            if session.chat.cards.isEmpty { session.chat.open(ThingRef(.day)) }
        }
        .task { await session.waiting.refresh() }
        .sheet(isPresented: $chat.isEverythingShown) { EverythingView(session: session) }
        .fullScreenCover(item: $chat.full) { ref in ThingScreen(ref: ref, session: session) }
        .asksOutside(session)
        .demoLinks(session.isDemo)
    }

    private var header: some View {
        HStack {
            HStack(spacing: 9) {
                Circle().strokeBorder(Palette.ink, lineWidth: 3).frame(width: 14, height: 14)
                Text("eido").font(.headline)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("eido")
            .accessibilityAddTraits(.isHeader)
            Spacer()
            Button("Everything", systemImage: "square.grid.2x2") { session.chat.isEverythingShown = true }
                .buttonStyle(.quiet)
        }
        .foregroundStyle(Palette.ink)
        .padding(.horizontal, 20)
        .padding(.vertical, 4)
    }

    private var log: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    ForEach(session.chat.items) { item in
                        switch item.content {
                        case .entry(let entry): EntryView(entry: entry, session: session)
                        case .card(let card):
                            if let asked = card.asked { MyMessage(text: asked) }
                            ThingCard(card: card, session: session)
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: session.chat.cards.last?.id) { _, id in
                if let id { proxy.scrollTo(ChatModel.Item.ID.card(id), anchor: .top) }
            }
            .onChange(of: session.ask.entries.last) { old, entry in
                guard let entry else { return }
                proxy.scrollTo(ChatModel.Item.ID.entry(entry.id), anchor: .bottom)
                if let said = AskPresentation.announcement(for: entry),
                   old?.id != entry.id || old.flatMap(AskPresentation.announcement) != said {
                    AccessibilityNotification.Announcement(AttributedString(said)).post()
                }
            }
        }
    }

    private var dock: some View {
        VStack(spacing: 4) {
            shortcuts
            VoiceStatus(voice: session.voice)
            Composer(session: session)
        }
        .padding(.bottom, 8)
        .background(Palette.background)
    }

    private static let strip: [ThingKind] = [.day, .waiting, .bills, .clean, .documents, .done]

    private var shortcuts: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(Self.strip, id: \.self) { kind in
                    if let thing = Thing.of(kind) {
                        Chip(title: thing.title, symbol: thing.symbol,
                             count: kind == .waiting ? session.waiting.count : 0) {
                            session.chat.open(ThingRef(kind), asked: thing.title)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel("Shortcuts")
    }
}

/// Says, for as long as the demo is open, that nothing in it is real.
struct DemoNote: View {
    var text = "Demo with made-up data. Nothing is sent."

    var body: some View {
        Text(verbatim: text)
            .font(.footnote)
            .foregroundStyle(Palette.muted)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            // Under a title bar its colour would run on behind the title.
            .background(Palette.well, ignoresSafeAreaEdges: .horizontal)
    }
}

extension View {
    /// One quiet word at the top of a screen that covers the chat, and with it the chat's own note, so
    /// nobody takes an approval in the demo for a real one.
    func demoMark(_ isDemo: Bool) -> some View {
        safeAreaInset(edge: .top, spacing: 0) {
            if isDemo { DemoNote(text: "Demo") }
        }
    }
}

/// What the owner said, on their side of the chat.
struct MyMessage: View {
    let text: String

    var body: some View {
        Text(text)
            .foregroundStyle(Palette.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 18))
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 40)
            .accessibilityLabel("You")
            .accessibilityValue(text)
    }
}

private struct Composer: View {
    let session: Session

    var body: some View {
        @Bindable var ask = session.ask
        VStack(alignment: .leading, spacing: 4) {
            if ask.isOverLimit {
                Text("Questions are limited to \(AskModel.maxQuestionLength) characters.")
                    .font(.footnote)
                    .foregroundStyle(Palette.stopped)
            }
            HStack(alignment: .bottom, spacing: 0) {
                TextField("Ask, or say what to do", text: $ask.draft, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(.vertical, 11)
                    .padding(.leading, 16)
                    .submitLabel(.send)
                    .onSubmit(session.chat.send)
                    .accessibilityLabel("Message eido")
                VoiceButton(voice: session.voice)
                if ask.isPending {
                    round("Stop", symbol: "stop.fill", action: ask.cancel)
                } else {
                    round("Send", symbol: "arrow.up", action: session.chat.send).disabled(!ask.canSend)
                }
            }
            .background(Palette.card, in: RoundedRectangle(cornerRadius: 24))
            .overlay { RoundedRectangle(cornerRadius: 24).strokeBorder(Palette.controlBorder) }
        }
        .padding(.horizontal, 16)
    }

    private func round(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.body.weight(.semibold))
                // The largest symbol its circle holds. A long press shows it large.
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .foregroundStyle(Palette.background)
                .frame(width: 36, height: 36)
                .background(Palette.ink, in: Circle())
                .frame(width: 44, height: 46)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(session.ask.canSend || session.ask.isPending ? 1 : 0.35)
        .accessibilityLabel(title)
        .accessibilityShowsLargeContentViewer { Label(title, systemImage: symbol) }
    }
}
