import SwiftUI

/// The foot of an approval, always in reach: what just happened, and what can be done now.
struct ApprovalBar: View {
    let model: ApprovalModel
    let session: Session
    /// The next proposal that waits.
    let next: String?
    let turnDownFirst: Bool
    let turnDown: () -> Void
    let edit: () -> Void
    let open: (String) -> Void
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let notice = model.notice {
                note(notice.text, state: notice.isProblem ? .stopped : .waiting, isProblem: notice.isProblem)
            }
            switch model.step {
            case .loading: EmptyView()
            case .ready: if !model.isConfirm { ready }
            case .blocked(let problem): blocked(problem)
            case .decided(let outcome): decided(outcome)
            case .gone(let problem): gone(problem)
            case .unconfirmed(let text): unconfirmed(text)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, isEmpty ? 0 : 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.background)
        .overlay(alignment: .top) {
            if !isEmpty { Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true) }
        }
    }

    private var isEmpty: Bool {
        guard model.notice == nil else { return false }
        return model.step == .loading || (model.step == .ready && model.isConfirm)
    }

    private func note(_ text: String, state: FlowState, isProblem: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: state)
            Text(verbatim: text).foregroundStyle(isProblem ? Palette.stopped : Palette.ink)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Deciding

    @ViewBuilder
    private var ready: some View {
        if let facts = model.facts, let content = model.content {
            ApprovalNotesView(facts: facts)
            if facts.held != nil, !model.isSpent { lookAgain }
            ApprovalReach(text: facts.name)
            ApprovalReach(text: facts.reach(content))
        }
        if model.waitsForOriginal, !model.isSpent { original }
        if model.isSpent, model.work == nil {
            if model.isSlow { LoadingNote(isSlow: true) }
            RowOrStack(stackAlignment: .center, lastOnTop: true) {
                turnDownButton
                Button("Read it again") { Task { await model.reload() } }.buttonStyle(.primaryWide)
            }
        } else {
            RowOrStack(stackAlignment: .center, lastOnTop: true) {
                turnDownButton
                if canEdit { editButton }
                approveButton
            }
        }
    }

    /// The gate looks once more for what this is about. Turning it down needs no wait.
    private var lookAgain: some View {
        Button("Try again") { Task { await model.reload() } }
            .buttonStyle(.outlineWide)
            .disabled(model.work != nil)
    }

    /// A forward can't go before the email it passes on was on screen. Turning it down needs no wait.
    @ViewBuilder
    private var original: some View {
        if let loader = model.original, loader.problem != nil {
            note("The original can't be read right now.", state: .stopped, isProblem: true)
            Button("Try again") { Task { await loader.refresh() } }
                .buttonStyle(.outlineWide)
                .disabled(loader.isLoading)
        }
        Text("Approve opens once the original has loaded").font(.subheadline).foregroundStyle(Palette.muted)
    }

    private var canEdit: Bool { model.approval.map { EditForm.canEdit($0) } ?? false }

    private var approveButton: some View {
        Button { Task { await model.approve() } } label: {
            HStack(spacing: 8) {
                if model.work == .approving {
                    ProgressView()
                } else if model.needsFace {
                    Image(systemName: Biometry.here.symbol).accessibilityHidden(true)
                }
                Text(verbatim: model.content?.button ?? "Approve")
            }
        }
        .buttonStyle(EidoButtonStyle(weight: turnDownFirst ? .outline : .primary, wide: true))
        .disabled(!model.canApprove)
        .accessibilityHint(model.needsFace ? "Asks for \(Biometry.here.name)" : "")
    }

    private var editButton: some View {
        Button("Edit", action: edit).buttonStyle(.outline).disabled(!model.canEdit)
    }

    private var turnDownButton: some View {
        Button("Turn down", action: turnDown)
            .buttonStyle(EidoButtonStyle(weight: turnDownFirst ? .primary : .outline))
            .disabled(!model.canTurnDown)
    }

    // MARK: - Nothing to approve

    @ViewBuilder
    private func blocked(_ problem: ApprovalProblem) -> some View {
        note(ApprovalModel.readingMessage(problem), state: .stopped, isProblem: true)
        RowOrStack(stackAlignment: .center, lastOnTop: true) {
            if model.canTurnDown { turnDownButton }
            Button("Try again") { Task { await model.reload() } }.buttonStyle(.outlineWide)
        }
        .disabled(model.work != nil)
    }

    // MARK: - After

    @ViewBuilder
    private func decided(_ outcome: ApprovalOutcome) -> some View {
        note(outcome.text, state: outcome.state, isProblem: outcome.hasMore && !outcome.isRunning)
        if outcome.hasMore { activity }
        onward
    }

    @ViewBuilder
    private func gone(_ problem: ApprovalProblem) -> some View {
        note(problem.message, state: .stopped, isProblem: false)
        if let edited = session.waiting.items.first(where: { $0.editedFrom == model.intentId }) {
            Button("Open the edited one") { open(edited.id) }.buttonStyle(.outlineWide)
        }
        onward
    }

    @ViewBuilder
    private func unconfirmed(_ text: String) -> some View {
        note(text, state: .stopped, isProblem: true)
        activity
        Button("Check again") { Task { await model.reload() } }.buttonStyle(.outlineWide)
        onward
    }

    private var activity: some View {
        Button("Open What eido did") { session.chat.show(ThingRef(.done, ["intent": model.intentId])) }
            .buttonStyle(.outlineWide)
    }

    /// Goes on to the next one, or back to the chat when nothing else waits.
    @ViewBuilder
    private var onward: some View {
        if let next {
            Button("Next") { open(next) }.buttonStyle(.primaryWide)
        } else {
            Button("Back to the chat", action: close).buttonStyle(.primaryWide)
        }
    }
}
