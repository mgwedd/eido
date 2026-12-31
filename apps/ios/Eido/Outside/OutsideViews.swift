import SwiftUI

/// How much of one thing goes, as dots: one for "that something is there", all five for every word.
private struct AmountDots: View {
    let level: Int
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 5

    var body: some View {
        HStack(spacing: size * 0.6) {
            ForEach(1...OutsideGift.levels, id: \.self) { dot in
                Circle()
                    .strokeBorder(Palette.line, lineWidth: 1)
                    .background(Circle().fill(dot <= level ? Palette.line : .clear))
                    .frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

/// What an outside AI gets, a line each.
private struct OutsideGiftRows: View {
    let gifts: [OutsideGift]

    var body: some View {
        ThingRows {
            ForEach(gifts) { gift in
                ThingRow(title: gift.title, detail: gift.amount) {
                    Image(systemName: gift.symbol)
                        .foregroundStyle(Palette.muted)
                        .frame(minWidth: 26)
                        .accessibilityHidden(true)
                } trailing: {
                    AmountDots(level: gift.level)
                }
            }
        }
    }
}

/// The same in one line of pictures, with the words behind a mark.
private struct OutsideGiftMarks: View {
    let gifts: [OutsideGift]
    let name: String
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 40

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: width), spacing: 6, alignment: .leading)], alignment: .leading, spacing: 10) {
                ForEach(gifts) { gift in
                    VStack(spacing: 6) {
                        Image(systemName: gift.symbol).foregroundStyle(Palette.secondary)
                        AmountDots(level: gift.level)
                    }
                    .frame(width: width)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(name) gets")
            .accessibilityValue(OutsideGift.words(gifts))
            Tip(about: "What \(name) gets", text: OutsideGift.words(gifts))
        }
    }
}

// MARK: - The picture on the owner's card

/// The Mac, and on the line under it every AI outside it that gets something.
struct OutsideSection: View {
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SettingHeader(
                title: "AI outside your Mac",
                tip: "eido answers on your Mac. Another company's AI gets something only where your settings on the Mac say so, and a question you type here only if you allow it here too. Passwords and sign-in codes never go.")
            Loaded(loader: session.outside.loader) { found in
                VStack(alignment: .leading, spacing: 0) { line(found.readers) }
            }
        }
    }

    @ViewBuilder
    private func line(_ readers: [OutsideReader]) -> some View {
        FlowRow(above: nil, below: readers.first.map(state)) {
            FlowNode(symbol: "laptopcomputer")
        } content: {
            VStack(alignment: .leading, spacing: 2) {
                Text(readers.isEmpty ? "Everything stays on your Mac" : "Your Mac").foregroundStyle(Palette.ink)
                if readers.isEmpty { Text("No outside AI is on.").font(.subheadline).foregroundStyle(Palette.muted) }
            }
            .frame(minHeight: 32, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
        ForEach(Array(readers.enumerated()), id: \.element.id) { index, reader in
            FlowRow(above: state(reader), below: index + 1 < readers.count ? state(readers[index + 1]) : nil) {
                FlowNode(symbol: "sparkles", state: state(reader))
            } content: {
                OutsideReaderView(reader: reader, model: session.outside)
            }
        }
    }

    /// Solid where something goes, dashed while the owner has not said, cut where they said no.
    private func state(_ reader: OutsideReader) -> FlowState {
        guard reader.asked else { return .done }
        return switch session.outside.said[reader.party] {
        case true?: .done
        case false?: .stopped
        case nil: .waiting
        }
    }
}

/// One outside AI: whether questions from this iPhone may reach it, and what it gets.
private struct OutsideReaderView: View {
    let reader: OutsideReader
    let model: OutsideModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if reader.asked {
                Toggle(isOn: Binding(
                    get: { model.said[reader.party] == true }, set: { model.say($0, about: reader.party) })
                ) { words }
                    .tint(Palette.line)
                    .accessibilityLabel("Questions from this iPhone may reach \(reader.name)")
            } else {
                words.accessibilityElement(children: .combine)
            }
            OutsideGiftMarks(gifts: OutsideGift.all(of: reader), name: reader.name)
        }
        .padding(.bottom, 8)
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: reader.name).foregroundStyle(Palette.ink)
            Text(OutsideWords.state(reader, said: model.said[reader.party]))
                .font(.subheadline)
                .foregroundStyle(Palette.muted)
        }
    }
}

enum OutsideWords {
    static func state(_ reader: OutsideReader, said: Bool?) -> String {
        guard reader.asked else { return "Turned on in eido on your Mac" }
        return switch said {
        case true?: "May help with questions from here"
        case false?: "Off for questions from here"
        case nil: "You will be asked first"
        }
    }
}

// MARK: - The question

/// Asks for a yes before the first question that could reach an outside AI, one of them at a time.
private struct OutsideQuestion: View {
    let session: Session
    /// Kept while the screen closes, when nothing is asked any more.
    @State private var reader: OutsideReader?
    @ScaledMetric(relativeTo: .body) private var node: CGFloat = 32
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss

    init(session: Session) {
        self.session = session
        _reader = State(initialValue: session.outside.asking)
    }

    var body: some View {
        NavigationStack {
            Group {
                if let reader { page(reader) }
            }
            .background(Palette.background)
            .demoMark(session.isDemo)
            .navigationTitle("Before you ask")
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .tint(Palette.ink)
        .onChange(of: session.outside.asking) { _, next in
            if let next { reader = next }
        }
    }

    private func page(_ reader: OutsideReader) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                picture(reader)
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: "May your Mac ask \(reader.name)?")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("It is another company's AI. What it gets leaves your Mac, under that company's terms.")
                        .foregroundStyle(Palette.secondary)
                }
                VStack(alignment: .leading, spacing: 0) {
                    SettingHeader(
                        title: "What it gets",
                        tip: "At most this much, and only when your settings on the Mac let it help. Passwords and sign-in codes never go.")
                    OutsideGiftRows(gifts: OutsideGift.all(of: reader))
                }
                // In the largest text sizes a foot would leave the page no room.
                if typeSize.isAccessibilitySize { buttons(reader) }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !typeSize.isAccessibilitySize { buttons(reader).padding(20).background(Palette.background) }
        }
    }

    private func picture(_ reader: OutsideReader) -> some View {
        HStack(alignment: .top, spacing: 6) {
            stop("iphone", "This iPhone", .done)
            run(.done)
            stop("laptopcomputer", "Your Mac", .done)
            run(.waiting)
            stop("sparkles", reader.name, .waiting)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: "From this iPhone to your Mac, and from there to \(reader.name), if you say yes"))
    }

    private func stop(_ symbol: String, _ name: String, _ state: FlowState) -> some View {
        VStack(spacing: 6) {
            FlowNode(symbol: symbol, state: state)
            if !typeSize.isAccessibilitySize {
                Text(verbatim: name).font(.caption).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
            }
        }
    }

    private func run(_ state: FlowState) -> some View {
        FlowLine(state: state, axis: .horizontal).padding(.top, (node - 12) / 2).frame(minWidth: 16, maxWidth: .infinity)
    }

    private func buttons(_ reader: OutsideReader) -> some View {
        VStack(spacing: 10) {
            Button("Yes, ask \(reader.name)") { session.outside.say(true, about: reader.party) }
                .buttonStyle(.primaryWide)
            Button("No, stay on my Mac") { session.outside.say(false, about: reader.party) }
                .buttonStyle(.outlineWide)
            Text("You can change this under You and your accounts.")
                .font(.footnote)
                .foregroundStyle(Palette.muted)
                .multilineTextAlignment(.center)
        }
    }
}

extension View {
    /// Reads which outside AIs there are, and asks about a new one before a question can reach it.
    func asksOutside(_ session: Session) -> some View { modifier(AsksOutside(session: session)) }
}

private struct AsksOutside: ViewModifier {
    let session: Session

    func body(content: Content) -> some View {
        content
            .reads(session.outside.loader, in: session)
            .sheet(
                isPresented: Binding(
                    get: { session.outside.asking != nil }, set: { if !$0 { session.outside.letGo() } }),
                onDismiss: { session.outside.letGo() }
            ) { OutsideQuestion(session: session) }
    }
}
