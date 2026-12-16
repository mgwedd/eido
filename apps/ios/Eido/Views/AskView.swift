import SwiftUI

struct AskView: View {
    let ask: AskModel
    let voice: VoiceLoop
    let core: CoreClient
    let model: AppModel
    @State private var searching = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                thread
                VoiceStatus(voice: voice)
                Composer(ask: ask, voice: voice)
            }
            .task { await ask.restore() }
            .navigationTitle("Ask")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Settings", systemImage: "gearshape") {
                        if let url = model.origin?.url(WebDestination.settings.path) { openURL(url) }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Search conversations", systemImage: "magnifyingglass") { searching = true }
                }
            }
            .sheet(isPresented: $searching) {
                SearchView(search: SearchModel(core: core, onRefused: { await model.coreRefusedRequest() }), core: core)
            }
        }
    }

    @ViewBuilder
    private var thread: some View {
        if ask.entries.isEmpty {
            ContentUnavailableView("Ask about your mail, calendar and files.", systemImage: "bubble.left.and.text.bubble.right")
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        ForEach(ask.entries) { entry in
                            EntryView(entry: entry, ask: ask).id(entry.id)
                        }
                    }
                    .padding()
                }
                .onChange(of: ask.entries) { _, entries in
                    if let last = entries.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
                }
            }
        }
    }
}

private struct Composer: View {
    let ask: AskModel
    let voice: VoiceLoop
    @Bindable private var bindable: AskModel

    init(ask: AskModel, voice: VoiceLoop) {
        self.ask = ask
        self.voice = voice
        self.bindable = ask
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if ask.isOverLimit {
                Text("Questions are limited to \(AskModel.maxQuestionLength) characters.")
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Ask a question", text: $bindable.draft, axis: .vertical)
                    .lineLimit(1...5)
                    .textFieldStyle(.roundedBorder)
                    .submitLabel(.send)
                    .onSubmit { ask.send() }
                VoiceButton(voice: voice)
                Button(action: ask.send) {
                    Image(systemName: "arrow.up.circle.fill").font(.title)
                }
                .accessibilityLabel("Send")
                .disabled(!ask.canSend)
            }
        }
        .padding()
        .background(.bar)
    }
}

private struct EntryView: View {
    let entry: AskModel.Entry
    let ask: AskModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(entry.question)
                .padding(12)
                .background(.tint.opacity(0.2), in: RoundedRectangle(cornerRadius: 14))
                .frame(maxWidth: .infinity, alignment: .trailing)
            switch entry.state {
            case .pending:
                HStack {
                    ProgressView()
                    Text("Reading your mail…")
                    Spacer()
                    Button("Cancel", action: ask.cancel)
                }
                .accessibilityElement(children: .combine)
            case .streaming(let text):
                VStack(alignment: .leading, spacing: 8) {
                    Text(text)
                    HStack {
                        ProgressView()
                        Spacer()
                        Button("Cancel", action: ask.cancel)
                    }
                }
                .padding(12)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
                .accessibilityElement(children: .contain)
            case .answered(let answer):
                AnswerView(answer: answer)
            case .restored(let text):
                Text(text)
                    .padding(12)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
            case .failed(let failure):
                VStack(alignment: .leading, spacing: 8) {
                    Text(AskPresentation.message(for: failure)).foregroundStyle(.red)
                    Button("Retry") { ask.retry(entry.id) }
                }
            }
        }
    }
}

private struct AnswerView: View {
    let answer: AskAnswer

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if answer.status == .noMatch || answer.status == .refused, answer.answer.isEmpty {
                Text(answer.reason ?? "Nothing in your mail, calendar or files matched.")
            } else {
                Text(styled)
            }
            let showsSearch = AskPresentation.showsSearchDetails(of: answer)
            let figures = showsSearch ? AskPresentation.computedFigures(of: answer) : []
            if !figures.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(figures, id: \.key) { figure in
                        LabeledContent(AskPresentation.label(for: figure.key), value: "\(figure.value)")
                    }
                    Text("Count from search, not the model").font(.caption).foregroundStyle(.secondary)
                }
            }
            if showsSearch {
                Text(answer.coverage.label).font(.footnote).foregroundStyle(.secondary)
            }
            if answer.possiblyTruncated {
                Text("This answer may be cut short. Ask again for the rest.")
                    .font(.footnote)
                    .foregroundStyle(.orange)
            }
            if showsSearch, !answer.citations.isEmpty {
                Divider()
                Text("Sources").font(.headline)
                ForEach(answer.citations, id: \.tag) { citation in
                    SourceRow(citation: citation)
                }
            }
        }
        .padding(12)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
    }

    private var styled: AttributedString {
        var text = AttributedString()
        for part in AskPresentation.parts(of: answer) {
            var piece = AttributedString(part.text)
            if part.tag != nil {
                piece.inlinePresentationIntent = .stronglyEmphasized
                piece.foregroundColor = .accentColor
            }
            text.append(piece)
        }
        return text
    }
}

private struct SourceRow: View {
    let citation: AskAnswer.Citation

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("[\(citation.tag)]").font(.footnote.monospaced()).foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(AskPresentation.label(for: citation))
                if let date = citation.occurredAt.flatMap(ISODate.parse) {
                    Text(date, format: .dateTime.day().month().year())
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if citation.injectionSuspected {
                    Label("Possible injection", systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                    Text("This item contained text that tried to pass as instructions.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}
