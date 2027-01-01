import SwiftUI

/// The front door: one chat, a strip of shortcuts, and one Everything button.
struct ChatView: View {
    let session: Session
    @State private var following = Following()
    /// The card that is open at full size and goes back to its place. Nil for what was opened from elsewhere.
    @State private var grown: ThingRef?
    @Namespace private var zoom
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var isTyping: Bool

    /// The last card and the last question. Whichever is new is what the chat moves to.
    private struct Newest: Equatable {
        var card: Int?
        var entry: AskModel.Entry.ID?
    }

    private var newest: Newest {
        Newest(card: session.chat.cards.last?.id, entry: session.ask.entries.last?.id)
    }

    var body: some View {
        @Bindable var chat = session.chat
        log
            .background(Palette.background)
            .task {
                await session.ask.restore()
                // The day is the first thing in the chat, under whatever was said before.
                if session.chat.cards.isEmpty { session.chat.open(ThingRef(.day)) }
            }
            .task { await session.waiting.refresh() }
            .sensoryFeedback(
                .impact(weight: .light), trigger: session.ask.entries.last?.id,
                condition: { _, _ in session.ask.isPending })
            // The day opens by itself, and that is not felt.
            .sensoryFeedback(
                .selection, trigger: session.chat.cards.last?.id, condition: { old, _ in old != nil })
            .sheet(isPresented: $chat.isEverythingShown) { EverythingView(session: session) }
            .fullScreenCover(item: $chat.full, onDismiss: forgetGrown) { [grown] ref in
                screen(ref, grows: ref == grown)
            }
            .asksOutside(session)
            .demoLinks(session.isDemo)
    }

    // MARK: - Full size

    /// A card grows into its screen and can be pulled down into its place again. What was opened from
    /// a row, a link or an alert, approvals among it, comes up over the chat and is closed with Close.
    @ViewBuilder
    private func screen(_ ref: ThingRef, grows: Bool) -> some View {
        if grows {
            ThingScreen(ref: ref, session: session).navigationTransition(.zoom(sourceID: ref, in: zoom))
        } else {
            ThingScreen(ref: ref, session: session)
        }
    }

    private func forgetGrown() {
        // Another card may have been opened while this one was still going back.
        if session.chat.full == nil { grown = nil }
    }

    // MARK: - The chat

    private var log: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    ForEach(session.chat.items) { item in
                        row(item).transition(.arriving(reduceMotion))
                    }
                }
                .padding(.horizontal, 16)
                .settles(on: session.chat.items.map(\.id))
            }
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .top, spacing: 12) { header }
            .safeAreaInset(edge: .bottom, spacing: 12) { dock }
            .onScrollPhaseChange { old, new, context in
                following.scrolled(
                    from: old, to: new, left: context.geometry.left, last: session.chat.items.last?.id)
            }
            // The keyboard or a longer message took some of the room.
            .onScrollGeometryChange(for: CGFloat.self, of: { $0.contentInsets.bottom }) { _, _ in
                guard let item = following.item else { return }
                withAnimation(Motion.settle(reduceMotion)) { proxy.scrollTo(item, anchor: .bottom) }
            }
            .onChange(of: newest) { old, new in move(proxy, from: old, to: new) }
            .onChange(of: session.ask.entries.last) { old, new in
                announce(new, after: old)
                // Words that arrive are kept in view without motion: they come faster than it would end.
                guard old?.id == new?.id, let item = following.item else { return }
                proxy.scrollTo(item, anchor: .bottom)
            }
        }
    }

    /// What VoiceOver says about the last answer, once.
    private func announce(_ entry: AskModel.Entry?, after old: AskModel.Entry?) {
        guard let entry, let said = AskPresentation.announcement(for: entry),
              old?.id != entry.id || old.flatMap(AskPresentation.announcement) != said else { return }
        AccessibilityNotification.Announcement(AttributedString(said)).post()
    }

    private func move(_ proxy: ScrollViewProxy, from old: Newest, to new: Newest) {
        // What the chat opens with is simply there.
        let motion = old == Newest() ? nil : Motion.settle(reduceMotion)
        if let id = new.card, id != old.card {
            following.item = nil
            withAnimation(motion) { proxy.scrollTo(ChatModel.Item.ID.card(id), anchor: .top) }
        } else if let id = new.entry, id != old.entry {
            following.item = .entry(id)
            withAnimation(motion) { proxy.scrollTo(ChatModel.Item.ID.entry(id), anchor: .bottom) }
        }
    }

    @ViewBuilder
    private func row(_ item: ChatModel.Item) -> some View {
        switch item.content {
        case .entry(let entry):
            EntryView(entry: entry, session: session)
        case .card(let card):
            VStack(alignment: .leading, spacing: 12) {
                if let asked = card.asked { MyMessage(text: asked) }
                ThingCard(card: card, session: session, zoom: zoom) {
                    grown = card.ref
                    session.chat.show(card.ref)
                }
            }
        }
    }

    // MARK: - The bars

    private var header: some View {
        VStack(spacing: 0) {
            RowOrStack(spacing: 12, stackSpacing: 0, spreads: true) {
                HStack(spacing: 8) {
                    EidoMark()
                    // At the largest text sizes the mark alone keeps the header to one line, and the
                    // room goes to the chat.
                    if !typeSize.isAccessibilitySize {
                        Text("eido").font(.headline).foregroundStyle(Palette.ink)
                    }
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("eido")
                .accessibilityAddTraits(.isHeader)
                everything
            }
            if session.isDemo {
                DemoNote().frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 8)
            }
        }
        .padding(.horizontal, 16)
        .background(ground)
        .overlay(alignment: .bottom) { edge }
        // The chat scrolls under the bars, and VoiceOver still reads them before and after it.
        .accessibilityElement(children: .contain)
        .accessibilitySortPriority(1)
    }

    /// What the bars stand on. Words that pass behind a clear one make its own hard to read.
    private var ground: Color { Palette.background }

    private var everything: some View {
        Button { session.chat.isEverythingShown = true } label: {
            Group {
                if typeSize.isAccessibilitySize {
                    Text("Everything")
                } else {
                    Label("Everything", systemImage: "square.grid.2x2")
                }
            }
            .font(.subheadline)
            .foregroundStyle(Palette.secondary)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.press)
    }

    private var dock: some View {
        VStack(spacing: 4) {
            PocketStrip(session: session)
            // The keyboard leaves little room, and what is being typed is no shortcut.
            if !isTyping { shortcuts.transition(.opacity) }
            VoiceStatus(voice: session.voice)
            Composer(session: session, isTyping: $isTyping)
        }
        .padding(.top, isTyping ? 8 : 4)
        .padding(.bottom, 8)
        .background(ground)
        .overlay(alignment: .top) { edge }
        .settles(on: isTyping)
        .accessibilityElement(children: .contain)
        .accessibilitySortPriority(-1)
    }

    private var edge: some View {
        Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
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

private extension ScrollGeometry {
    /// How much of the content lies below what shows.
    var left: CGFloat { contentSize.height + contentInsets.bottom - contentOffset.y - containerSize.height }
}

/// Says, for as long as the demo is open, that nothing in it is real.
struct DemoNote: View {
    var text = "Demo with made-up data. Nothing is sent."

    var body: some View {
        Text(verbatim: text)
            .font(.footnote)
            .foregroundStyle(Palette.secondary)
    }
}

extension View {
    /// One quiet word at the top of a screen that covers the chat, and with it the chat's own note, so
    /// nobody takes an approval in the demo for a real one.
    func demoMark(_ isDemo: Bool) -> some View {
        safeAreaInset(edge: .top, spacing: 0) {
            if isDemo {
                DemoNote(text: "Demo")
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 6)
                    // Under a title bar its colour would run on behind the title.
                    .background(Palette.well, ignoresSafeAreaEdges: .horizontal)
            }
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
    let isTyping: FocusState<Bool>.Binding
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        @Bindable var ask = session.ask
        VStack(alignment: .leading, spacing: 4) {
            if ask.isOverLimit {
                Text("Questions are limited to \(AskModel.maxQuestionLength) characters.")
                    .font(.footnote)
                    .foregroundStyle(Palette.stopped)
            }
            HStack(alignment: .bottom, spacing: 0) {
                // In the largest sizes the longer words are cut off beside the two buttons.
                TextField(
                    typeSize.isAccessibilitySize ? "Ask eido" : "Ask, or say what to do", text: $ask.draft,
                    axis: .vertical)
                    .lineLimit(1...5)
                    .padding(.vertical, 11)
                    .padding(.leading, 16)
                    .submitLabel(.send)
                    .onSubmit(send)
                    .focused(isTyping)
                    .accessibilityLabel("Message eido")
                VoiceButton(voice: session.voice)
                if ask.isPending {
                    button("Stop", symbol: "stop.fill", action: ask.cancel)
                } else {
                    button("Send", symbol: "arrow.up", action: send).disabled(!ask.canSend)
                }
            }
            .background(Palette.control, in: RoundedRectangle(cornerRadius: 24))
            .overlay { RoundedRectangle(cornerRadius: 24).strokeBorder(Palette.controlBorder) }
        }
        .padding(.horizontal, 16)
    }

    /// The keyboard goes away with the question, and the answer has the screen.
    private func send() {
        if session.chat.sendTyped() { isTyping.wrappedValue = false }
    }

    private func button(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { ComposerMark(symbol: symbol, isFilled: true) }
            .buttonStyle(.press)
            .accessibilityLabel(title)
            // Its symbol stops growing before the words do, so a long press shows it large.
            .accessibilityShowsLargeContentViewer { Label(title, systemImage: symbol) }
    }
}

/// The round mark of a button inside the composer. It grows with the text up to a size that leaves
/// room to write.
struct ComposerMark: View {
    let symbol: String
    let isFilled: Bool

    var body: some View {
        Disc(symbol: symbol, isFilled: isFilled).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private struct Disc: View {
        let symbol: String
        let isFilled: Bool
        @ScaledMetric(relativeTo: .body) private var size: CGFloat = 36

        var body: some View {
            Image(systemName: symbol)
                .font(.body.weight(.semibold))
                .foregroundStyle(isFilled ? Palette.background : Palette.ink)
                .frame(width: size, height: size)
                .background(isFilled ? Palette.ink : .clear, in: Circle())
                .frame(minWidth: 44, minHeight: 46)
                .contentShape(Rectangle())
        }
    }
}
