import SwiftUI

/// What a request in the chat came to: each change that was proposed, or the one thing eido has to
/// know first. Proposing approves nothing.
struct ProposalReplyView: View {
    let id: AskModel.Entry.ID
    let request: AskModel.Request
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch request.step {
            case .sending: WorkingNote()
            case .failed(let text): ProblemNote(text: text)
            case .unclear: UnclearNote(session: session)
            case .answered(let result): outcome(result)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func outcome(_ result: ProposalResult) -> some View {
        if let question = ProposalQuestion(result) {
            Text(question.text).foregroundStyle(Palette.ink)
            ForEach(question.options, id: \.value) { option in
                Button(ApprovalText.line(option.label)) { Task { await session.ask.choose(id, option.value) } }.buttonStyle(.outline)
            }
        } else if let why = ProposalWords.nothing(result) {
            Text(why).foregroundStyle(Palette.ink)
            Button("Add it to Things as written") { Task { await session.ask.keepAsTodo(id) } }.buttonStyle(.outline)
        } else {
            Text(ProposalWords.summary(result.intents)).foregroundStyle(Palette.ink)
            ThingRows {
                ForEach(result.intents) { intent in row(intent) }
            }
            if let rest = ProposalWords.rest(result) { ProblemNote(text: rest) }
        }
    }

    private func row(_ intent: ProposalResult.Intent) -> some View {
        let state = ProposalWords.state(intent)
        let does = ApprovalWords.describe(intent.kind)
        let outcome = ProposalWords.outcome(intent)
        return ThingRow(
            title: intent.title.map(ApprovalText.line) ?? does,
            detail: intent.title == nil ? outcome : "\(does) \u{00B7} \(outcome)",
            detailColor: state == .stopped ? Palette.stopped : Palette.muted, opens: true,
            action: { session.chat.show(ThingRef(state == .waiting ? .waiting : .done, ["intent": intent.intentId])) },
            leading: { StateDot(state: state) })
    }
}
