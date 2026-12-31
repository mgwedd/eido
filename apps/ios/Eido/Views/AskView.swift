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
                            EntryView(entry: entry, ask: ask, model: model).id(entry.id)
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
    let model: AppModel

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
                FollowUpsView(entry: entry, answer: answer, ask: ask, model: model)
            case .restored(let text, let readers):
                VStack(alignment: .leading, spacing: 12) {
                    Text(text)
                    if let readers { ReadersLine(text: readers) }
                }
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
            if let readers = AskPresentation.readers(of: answer) { ReadersLine(text: readers) }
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

/// The changes an answer offers to propose. Tapping one queues it for approval; the owner opens
/// the web app to review and sign, because the app never signs.
private struct FollowUpsView: View {
    let entry: AskModel.Entry
    let answer: AskAnswer
    let ask: AskModel
    let model: AppModel
    @Environment(\.openURL) private var openURL

    var body: some View {
        let followUps = AskPresentation.followUps(of: answer)
        if !followUps.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(followUps.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(followUps[index].label).font(.subheadline)
                        control(for: entry.proposals[index], index: index)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
                    .accessibilityElement(children: .contain)
                }
            }
        }
    }

    @ViewBuilder
    private func control(for proposal: AskModel.Proposal?, index: Int) -> some View {
        switch proposal {
        case nil:
            Button("Propose this change") {
                Task { await ask.propose(entry.id, followUp: index) }
            }
            .buttonStyle(.bordered)
        case .proposing:
            HStack {
                ProgressView()
                Text("Proposing…")
            }
            .accessibilityElement(children: .combine)
        case .proposed(let destination):
            VStack(alignment: .leading, spacing: 6) {
                Label(destination == .queue ? "Waiting for your approval." : "Proposed.", systemImage: "checkmark.circle")
                    .font(.footnote)
                open(destination)
            }
        case .failed:
            VStack(alignment: .leading, spacing: 6) {
                Text("Could not confirm the proposal. Check Activity before trying again.")
                    .font(.footnote)
                    .foregroundStyle(.red)
                open(.activity)
            }
        }
    }

    private func open(_ destination: WebDestination) -> some View {
        Button {
            if let url = model.origin?.url(destination.path) { openURL(url) }
        } label: {
            Label("Open \(destination.title) in Eido", systemImage: "safari")
        }
        .buttonStyle(.borderedProminent)
    }
}

/// Who read the owner's items for an answer: an AI outside eido, or the Mac alone.
struct ReadersLine: View {
    let text: String

    var body: some View {
        Text(text).font(.footnote).foregroundStyle(.secondary)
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
