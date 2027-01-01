import SwiftUI

/// The foot of an approval, always in reach: what just happened, and what can be done now.
struct ApprovalBar: View {
    let model: ApprovalModel
    let session: Session
    /// The next proposal that waits.
    let next: String?
    /// How many still wait after this one, once that is known.
    let left: Int?
    let turnDownFirst: Bool
    let turnDown: () -> Void
    let edit: () -> Void
    let open: (String) -> Void
    let close: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let notice = model.notice {
                note(notice.text, state: notice.isProblem ? .stopped : .waiting, isProblem: notice.isProblem)
            }
            switch model.step {
            case .loading: EmptyView()
            case .ready:
                if model.isUnreadableField {
                    turnDownButton
                } else if !model.isConfirm {
                    ready
                }
            case .blocked(let problem): blocked(problem)
            case .decided(let outcome): after { decided(outcome) }
            case .gone(let problem): after { gone(problem) }
            case .unconfirmed(let text): after { unconfirmed(text) }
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
        return model.step == .loading || (model.step == .ready && model.isConfirm && !model.isUnreadableField)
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
        if model.waitsForSort, !model.isSpent {
            Text("Approve opens once you can see who the mail is from").font(.subheadline).foregroundStyle(Palette.muted)
        }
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
        Button("Retry") { Task { await model.reload() } }
            .buttonStyle(.outlineWide)
            .disabled(model.work != nil)
    }

    /// A forward can't go before the email it passes on was on screen. Turning it down needs no wait.
    @ViewBuilder
    private var original: some View {
        if let loader = model.original, loader.problem != nil {
            note("The original can't be read right now.", state: .stopped, isProblem: true)
            Button("Retry") { Task { await loader.refresh() } }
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
        Button("Edit", action: edit).buttonStyle(.outline).disabled(!model.canEdit || !model.isPressable)
    }

    private var turnDownButton: some View {
        Button("Turn down", action: turnDown)
            .buttonStyle(EidoButtonStyle(weight: turnDownFirst ? .primary : .outline))
            .disabled(!model.canTurnDown || !model.isPressable)
    }

    // MARK: - Nothing to approve

    @ViewBuilder
    private func blocked(_ problem: ApprovalProblem) -> some View {
        note(ApprovalModel.readingMessage(problem), state: .stopped, isProblem: true)
        RowOrStack(stackAlignment: .center, lastOnTop: true) {
            if model.canTurnDown { turnDownButton }
            Button("Retry") { Task { await model.reload() } }.buttonStyle(.outlineWide)
        }
        .disabled(model.work != nil)
    }

    // MARK: - After

    /// What came of it, then the one next thing, then the rest.
    private func after<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) { content() }.transition(.arriving(reduceMotion))
    }

    @ViewBuilder
    private func decided(_ outcome: ApprovalOutcome) -> some View {
        EndingNote(
            text: outcome.text, state: outcome.state, isRunning: outcome.isRunning, isProblem: outcome.needsLook,
            isDrawn: true, isLast: left == 0 && !outcome.needsLook)
        if outcome.needsLook {
            activity(.primary)
            onward(.outline)
        } else {
            onward(.primary)
            if outcome.hasMore { activity(.quiet) }
        }
    }

    @ViewBuilder
    private func gone(_ problem: ApprovalProblem) -> some View {
        EndingNote(text: problem.message, state: .stopped, isLast: left == 0)
        if problem == .closed, let approval = model.approval,
           let rule = ActivityIssue.rule(kind: approval.kind, party: approval.prepared.party) {
            ActivityRuleLink(session: session, rule: rule)
        }
        if problem == .lapsed {
            if session.waiting.againFailed == model.intentId, let said = session.waiting.againProblem { note(said, state: .stopped, isProblem: true) }
            ProposeAgainButton(waiting: session.waiting, intentId: model.intentId, weight: .outline, open: open)
        }
        if let edited = session.waiting.items.first(where: { $0.editedFrom == model.intentId }) {
            Button("Open the edited one") { open(edited.id) }.buttonStyle(.primaryWide)
            onward(.outline)
        } else {
            onward(.primary)
        }
    }

    @ViewBuilder
    private func unconfirmed(_ text: String) -> some View {
        EndingNote(text: text, state: .stopped, isProblem: true)
        activity(.primary)
        Button("Check again") { Task { await model.reload() } }.buttonStyle(.outlineWide)
        onward(.quiet)
    }

    private func activity(_ weight: EidoButtonStyle.Weight) -> some View {
        Button("Open What eido did") { session.chat.show(ThingRef(.done, ["intent": model.intentId])) }
            .buttonStyle(EidoButtonStyle(weight: weight, wide: true))
    }

    private var nextTitle: String {
        if let left { "Next, \(left) left" } else { "Next" }
    }

    /// Goes on to the next one, or back to the chat when nothing else waits.
    @ViewBuilder
    private func onward(_ weight: EidoButtonStyle.Weight) -> some View {
        Group {
            if let next {
                Button(nextTitle) { open(next) }
            } else {
                Button("Back to the chat", action: close)
            }
        }
        .buttonStyle(EidoButtonStyle(weight: weight, wide: true))
    }
}

/// How a decision ended, at the end of a short line: what happened large, and what else there is to
/// know under it.
struct EndingNote: View {
    private let head: String
    private let rest: String?
    private let state: FlowState
    private let isRunning: Bool
    private let isProblem: Bool
    private let isLast: Bool
    /// The state on screen. It starts from waiting where the line is drawn to its end.
    @State private var shown: FlowState

    /// `isDrawn` for an ending that came just now, `isLast` when it is known that nothing else waits.
    init(
        text: String, state: FlowState, isRunning: Bool = false, isProblem: Bool = false, isDrawn: Bool = false,
        isLast: Bool = false
    ) {
        let sentences = ApprovalOutcome.sentences(text)
        head = sentences.first
        rest = sentences.rest
        self.state = state
        self.isRunning = isRunning
        self.isProblem = isProblem
        self.isLast = isLast
        _shown = State(initialValue: isDrawn && !isRunning ? .waiting : state)
    }

    var body: some View {
        FlowEnd(state: shown, isOpen: isRunning) {
            VStack(alignment: .leading, spacing: 4) {
                AddressText(head)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(isProblem ? Palette.stopped : Palette.ink)
                if let rest { AddressText(rest).foregroundStyle(isProblem ? Palette.stopped : Palette.secondary) }
                if isLast { Text("Nothing else waits for you.").foregroundStyle(Palette.secondary) }
            }
            .multilineTextAlignment(.leading)
        }
        .accessibilityElement(children: .combine)
        .onAppear { shown = state }
    }
}
