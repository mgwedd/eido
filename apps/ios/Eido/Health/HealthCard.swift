import SwiftUI

/// Whether eido is well. What is wrong comes first, each with what it costs and the one next step, in
/// the Mac's own words.
struct HealthCard: View {
    let session: Session
    @State private var model: HealthModel

    init(session: Session) {
        self.session = session
        _model = State(initialValue: HealthModel(session: session))
    }

    private struct Reading: Equatable {
        let revision: Int
        let round: Int
    }

    private var reading: Reading { Reading(revision: session.revision, round: model.round) }

    var body: some View {
        Loaded(loader: model.loader, awayNote: model.restart.note, rows: 4) { page in
            VStack(alignment: .leading, spacing: 16) {
                if page.isMacAway { macAway }
                problems(page.wrong, opensFirst: true)
                problems(page.notes, opensFirst: false)
                // With the Mac out of reach these only say again that they could not be read. A record that
                // does not add up is said whenever it is known.
                if model.loader.problem != .offline || model.proof.value?.isRecordBroken == true { proof }
                parts
                if !page.repaired.isEmpty { repaired(page.repaired) }
                checkNow
            }
        }
        .task(id: reading) { await readAgain({ await model.read() }, wait: { model.wait(after: $0) }) }
        .task(id: reading) { await model.proof.refresh() }
        .thingTitle(model.title)
    }

    private var macAway: some View {
        VStack(alignment: .leading, spacing: 14) {
            ProblemNote(
                text: "The part that keeps eido running is not answering on your Mac.",
                detail: "Some checks are missing here.")
            LookInTerminal()
        }
    }

    // MARK: Problems and notes

    /// Of what is wrong the first is open, so one next step stands out.
    @ViewBuilder
    private func problems(_ list: [SetupProblem], opensFirst: Bool) -> some View {
        if !list.isEmpty {
            ThingRows {
                ForEach(list) { problem in
                    ProblemRow(
                        problem: problem, session: session, startsOpen: opensFirst && problem.id == list.first?.id,
                        taken: model.taken)
                }
            }
        }
    }

    private func repaired(_ list: [SetupPage.Repaired]) -> some View {
        Folded(title: "Put right by eido itself, \(list.count)") {
            ThingRows {
                ForEach(Array(list.enumerated()), id: \.offset) { _, one in
                    ThingRow(title: one.says, detail: Self.time(one.at)) { StateDot(state: .done) }
                }
            }
        }
    }

    private static func time(_ stamp: String) -> String? {
        ISODate.parse(stamp)?.formatted(date: .abbreviated, time: .shortened)
    }

    // MARK: The rest

    @ViewBuilder
    private var proof: some View {
        if let lines = model.proof.value?.lines {
            ThingRows {
                ForEach(lines) { line in
                    ThingRow(title: line.title, detail: line.detail, spokenState: Self.spoken(line.state)) {
                        StateDot(state: line.state)
                    }
                }
            }
        }
    }

    private static func spoken(_ state: FlowState) -> String {
        switch state {
        case .done: "Fine"
        case .waiting: "Needs a look"
        case .stopped: "Problem"
        }
    }

    @ViewBuilder
    private var parts: some View {
        if let list = model.parts.value?.parts, !list.isEmpty {
            PartsList(parts: list, model: model).id(list.allSatisfy { $0.isRunning })
        }
        if let problem = model.problem { ProblemNote(text: problem) }
    }

    private var checkNow: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkButton(title: "Check now", isWorking: model.loader.isLoading, style: .outline, action: model.checkNow)
                .disabled(model.loader.isLoading)
            if let at = model.loader.readAt {
                Text(verbatim: "Checked at \(at.formatted(date: .omitted, time: .shortened))").modifier(Aside())
            }
        }
    }
}

/// One problem: what is so and, opened, what it means and the one next step.
private struct ProblemRow: View {
    let problem: SetupProblem
    let session: Session
    let taken: () -> Void
    @State private var isOpen: Bool

    init(problem: SetupProblem, session: Session, startsOpen: Bool, taken: @escaping () -> Void) {
        self.problem = problem
        self.session = session
        self.taken = taken
        _isOpen = State(initialValue: startsOpen)
    }

    var body: some View {
        if problem.means == nil, problem.fix == nil {
            words.padding(.vertical, 10)
        } else {
            DisclosureGroup(isExpanded: $isOpen) {
                VStack(alignment: .leading, spacing: 12) {
                    if let means = problem.means { Text(verbatim: means).foregroundStyle(Palette.secondary) }
                    if let fix = problem.fix {
                        SetupActionView(action: fix, session: session, isPrimary: isUrgent, taken: taken)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 12)
            } label: {
                words.padding(.vertical, 10)
            }
            .tint(Palette.muted)
            .multilineTextAlignment(.leading)
        }
    }

    private var isUrgent: Bool { problem.level == .stop || problem.level == .warn }

    private var words: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            MarkDot(mark: SetupMark(problem.level))
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: problem.title).font(.subheadline).foregroundStyle(Palette.muted)
                Text(verbatim: problem.says).foregroundStyle(Palette.ink)
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(spoken), \(problem.title), \(problem.says)")
    }

    private var spoken: String {
        switch problem.level {
        case .stop: "Stopped"
        case .warn: "Needs you"
        case .note: "Worth knowing"
        case .off: "Not in use"
        case .ok: "Fine"
        }
    }
}

/// What runs on the Mac, with start, stop and restart for the parts that can take it. Open by itself
/// when one does not run.
private struct PartsList: View {
    let parts: [EidoParts.Part]
    let model: HealthModel
    @State private var isOpen: Bool

    init(parts: [EidoParts.Part], model: HealthModel) {
        self.parts = parts
        self.model = model
        _isOpen = State(initialValue: !parts.allSatisfy { $0.isRunning })
    }

    private var isBusy: Bool { model.asking != nil || parts.contains { $0.isMoving } }
    private var mark: SetupMark {
        if parts.allSatisfy({ $0.isRunning }) { return .so }
        return parts.contains { $0.isMoving } ? .busy : .stopped
    }

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            ThingRows { ForEach(parts) { row($0) } }
        } label: {
            HStack(spacing: 12) {
                MarkDot(mark: mark)
                Text(verbatim: EidoParts.summary(parts)).foregroundStyle(Palette.ink)
            }
            .frame(minHeight: 44)
        }
        .tint(Palette.muted)
        .multilineTextAlignment(.leading)
    }

    private func row(_ part: EidoParts.Part) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ThingRow(title: part.title, detail: part.message.map { "\(part.standing). \($0)" } ?? part.standing) {
                MarkDot(mark: part.mark)
            }
            if !part.verbs.isEmpty {
                RowOrStack(spacing: 8, stackSpacing: 8) { ForEach(part.verbs, id: \.self) { button($0, part) } }
                    .padding(.bottom, 10)
            }
        }
    }

    private func button(_ verb: GateActs.PartVerb, _ part: EidoParts.Part) -> some View {
        WorkButton(title: HealthModel.words(verb), isWorking: false, style: .outline) {
            Task { await model.ask(verb, of: part) }
        }
        .disabled(isBusy)
        .accessibilityLabel(HealthModel.words(verb, part))
    }
}
