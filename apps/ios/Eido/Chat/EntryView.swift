import SwiftUI

/// One question and what came back.
struct EntryView: View {
    let entry: AskModel.Entry
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            MyMessage(text: entry.question)
            switch entry.state {
            case .pending:
                LoadingNote(isSlow: false)
                found
            case .streaming(let text):
                found
                AnswerText(text, session: session)
            case .answered(let answer):
                if let request = entry.request {
                    ProposalReplyView(id: entry.id, request: request, session: session)
                } else {
                    AnswerView(answer: answer, session: session)
                    FollowUpsView(entry: entry, answer: answer, session: session)
                }
            case .restored(let text):
                AnswerText(text, session: session).textSelection(.enabled)
            case .stopped:
                Text(AskPresentation.stopped).foregroundStyle(Palette.muted)
            case .failed(.unclear):
                UnclearNote(session: session)
            case .failed(let failure):
                ProblemNote(text: AskPresentation.message(for: failure), action: ("Try again", { session.ask.retry(entry.id) }))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// What the search found, there to open before the words about it are written.
    @ViewBuilder
    private var found: some View {
        if !entry.found.isEmpty {
            ThingRows {
                ForEach(entry.found, id: \.documentId) { item in
                    let place = DocumentText.source(item.source, mime: "message/rfc822")
                    ThingRow(
                        title: item.title.map(ApprovalText.line) ?? place, detail: item.title == nil ? nil : place,
                        opens: true, action: { session.chat.show(ThingRef(.document, ["id": item.documentId])) },
                        leading: {
                            Image(systemName: "doc.text").foregroundStyle(Palette.muted).accessibilityHidden(true)
                        })
                }
            }
        }
    }
}

/// Something that may have gone through is looked up, never simply sent again.
struct UnclearNote: View {
    let session: Session

    var body: some View {
        ProblemNote(
            text: ProposalWords.unclear, action: ("Open What eido did", { session.chat.show(ThingRef(.done)) }))
    }
}

private struct AnswerView: View {
    let answer: AskAnswer
    let session: Session
    @State private var showsSources = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if answer.status != .answered, answer.answer.isEmpty {
                Text(answer.reason ?? "Nothing in your mail, calendar or files matched.")
            } else {
                AnswerText(styled, session: session).textSelection(.enabled)
            }
            if answer.possiblyTruncated {
                Text("This answer may be cut short. Ask again for the rest.")
                    .font(.footnote)
                    .foregroundStyle(Palette.waiting)
            }
            if AskPresentation.showsSearchDetails(of: answer) { sources }
        }
        .foregroundStyle(Palette.ink)
    }

    /// Where the answer came from, folded to one line until it is asked for. A source that tried to
    /// pass as instructions is said at once.
    @ViewBuilder
    private var sources: some View {
        if answer.citations.contains(where: \.injectionSuspected) {
            Label("A source held text that tried to pass as instructions.", systemImage: "exclamationmark.triangle")
                .font(.footnote)
                .foregroundStyle(Palette.waiting)
        }
        DisclosureGroup(isExpanded: $showsSources) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(answer.citations, id: \.tag) { citation in
                    SourceRow(citation: citation) {
                        session.chat.show(ThingRef(.document, ["id": citation.documentId]))
                    }
                }
                ForEach(AskPresentation.computedFigures(of: answer), id: \.key) { figure in
                    LabeledContent(AskPresentation.label(for: figure.key), value: "\(figure.value)")
                }
                Text(answer.coverage.label).foregroundStyle(Palette.muted)
            }
            .font(.footnote)
            .padding(.top, 6)
        } label: {
            Text(answer.citations.isEmpty ? answer.coverage.label : answer.citations.count == 1 ? "1 source" : "\(answer.citations.count) sources")
                .font(.footnote)
                .foregroundStyle(Palette.muted)
                .frame(minHeight: 44, alignment: .leading)
        }
        .tint(Palette.muted)
    }

    private var styled: AttributedString {
        var text = AttributedString()
        for part in AskPresentation.parts(of: answer) {
            var piece = part.tag == nil ? CardLinks.styled(part.text) : AttributedString(part.text)
            if part.tag != nil {
                piece.font = .footnote
                piece.foregroundColor = Palette.muted
            }
            text.append(piece)
        }
        return text
    }
}

private struct SourceRow: View {
    let citation: AskAnswer.Citation
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(citation.tag).foregroundStyle(Palette.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(AskPresentation.label(for: citation)).foregroundStyle(Palette.ink)
                    if let date = citation.occurredAt.flatMap(ISODate.parse) {
                        Text(date, format: .dateTime.day().month().year()).foregroundStyle(Palette.muted)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(Palette.muted).accessibilityHidden(true)
            }
            .multilineTextAlignment(.leading)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// The changes an answer offers to propose. Proposing only puts one in line: approving it is a step
/// of its own, on the approval's screen, with Face ID.
private struct FollowUpsView: View {
    let entry: AskModel.Entry
    let answer: AskAnswer
    let session: Session

    var body: some View {
        let followUps = AskPresentation.followUps(of: answer)
        ForEach(followUps.indices, id: \.self) { index in
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    StateDot(state: state(entry.proposals[index]))
                    Text(followUps[index].label).foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
                control(for: entry.proposals[index], index: index)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.border) }
        }
    }

    private func state(_ proposal: AskModel.Proposal?) -> FlowState {
        switch proposal {
        case .ran: .done
        case .failed: .stopped
        case nil, .proposing, .waiting: .waiting
        }
    }

    @ViewBuilder
    private func control(for proposal: AskModel.Proposal?, index: Int) -> some View {
        switch proposal {
        case nil:
            Button("Propose this") {
                Task {
                    await session.ask.propose(entry.id, followUp: index)
                    session.changed()
                }
            }
            .buttonStyle(.outline)
        case .proposing:
            LoadingNote(isSlow: false)
        case .waiting(let intent):
            Button("Review") { session.chat.show(ThingRef(.waiting, ["intent": intent])) }.buttonStyle(.primary)
        case .ran(let intent):
            Button("See it") { session.chat.show(ThingRef(.done, ["intent": intent])) }.buttonStyle(.outline)
        case .failed:
            ProblemNote(
                text: "No answer came back, so this may or may not be proposed.",
                action: ("Check What eido did", { session.chat.open(ThingRef(.done)) }))
        }
    }
}
