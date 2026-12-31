import SwiftUI

/// Setting eido up: the one next step for this person, or the list of what is on and what could be.
/// Every step, word and button is the Mac's own.
struct SetupCard: View {
    let session: Session
    let size: ThingSize
    @State private var model: SetupModel

    init(session: Session, feature: String?, size: ThingSize) {
        self.session = session
        self.size = size
        _model = State(initialValue: SetupModel(session: session, feature: feature))
    }

    private struct Reading: Equatable {
        let revision: Int
        let moves: Int
    }

    var body: some View {
        Loaded(loader: model.loader, awayNote: model.restart.note) { page in
            if page.isMacAway {
                macAway
            } else {
                VStack(alignment: .leading, spacing: 16) {
                    if let at = model.step {
                        StepView(at: at, model: model, session: session).id(at.key)
                    } else {
                        SetupList(page: page, model: model, session: session, size: size)
                    }
                    if let problem = model.problem { ProblemNote(text: problem) }
                }
            }
        }
        .task(id: Reading(revision: session.revision, moves: model.moves)) {
            await readAgain({ await model.read() }, wait: { model.wait(after: $0) })
        }
        .thingTitle(model.title)
        .onChange(of: model.walk?.said) { _, said in
            if let said, !said.isEmpty { AccessibilityNotification.Announcement(said).post() }
        }
    }

    private var macAway: some View {
        VStack(alignment: .leading, spacing: 14) {
            MarkedLine(
                mark: .stopped, text: "The part that keeps eido running is not answering on your Mac.",
                detail: "What you already did is written down there, so the steps can't be shown.", isHeadline: false)
            LookInTerminal()
        }
    }
}

/// One step: what it is, what it opens, the button, and the way on.
private struct StepView: View {
    let at: StepAt
    let model: SetupModel
    let session: Session

    private var step: SetupStep { at.step }
    private var isDone: Bool { step.state == .done }
    private var place: Int { (at.feature.steps.firstIndex { $0.id == step.id } ?? 0) + 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            progress
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(verbatim: step.title)
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                if let tip = step.tip { Tip(about: "About this step: \(step.title)", text: tip) }
            }
            if let changed = step.changed { Text(verbatim: changed).foregroundStyle(Palette.ink) }
            if let how = SetupActionWords.how(at), !isDone { Text(verbatim: how).font(.subheadline).foregroundStyle(Palette.muted) }
            if let undone = model.putBack(for: step) {
                ProblemNote(text: undone.says, detail: undone.means)
            }
            if let opens = step.opens, !opens.isEmpty { BeforeYouPress(lines: opens) }
            SetupActionView(
                action: step.action, session: session, feature: at.feature.id, isPrimary: !isDone, taken: model.taken)
            state
            buttons
        }
    }

    private var progress: some View {
        let count = at.feature.steps.count
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 2) {
                Text(verbatim: at.feature.title).font(.subheadline).foregroundStyle(Palette.muted)
                Tip(about: "About \(at.feature.title)", text: at.feature.tip)
                Spacer(minLength: 8)
                if count > 1 {
                    Text(verbatim: "\(place) of \(count)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(Palette.muted)
                        .accessibilityHidden(true)
                }
            }
            if count > 1 { StepsLine(marks: at.feature.steps.map(mark), spoken: "Step \(place) of \(count)") }
        }
    }

    private func mark(_ other: SetupStep) -> SetupMark {
        if other.state == .done { return .so }
        return other.id == step.id ? .waits : .off
    }

    @ViewBuilder
    private var state: some View {
        if isDone {
            MarkedLine(mark: .so, text: "Done", isHeadline: false)
        } else if step.waitsForMac, step.action.isDoneElsewhere {
            MarkedLine(mark: .waits, text: "eido notices when this is done.", isHeadline: false)
        }
    }

    private var buttons: some View {
        RowOrStack(spacing: 24, stackSpacing: 8, spreads: true, lastOnTop: true) {
            back
            RowOrStack(spacing: 8, stackSpacing: 8) { onward }
        }
        .disabled(model.isRecording)
    }

    private var back: some View {
        Button("Back", systemImage: "chevron.left", action: model.back).buttonStyle(.quiet)
    }

    @ViewBuilder
    private var onward: some View {
        if isDone {
            Button("Next", action: model.next).buttonStyle(.outline)
        } else {
            Button("Later") { Task { await model.record(at, .skipped) } }.buttonStyle(.quiet)
            if step.ticks {
                WorkButton(title: "Done", isWorking: model.isRecording, style: .outline) {
                    Task { await model.record(at, .done) }
                }
            }
        }
    }
}

extension SetupAction {
    /// Done on the Mac or on a page, where this app does not see it.
    fileprivate var isDoneElsewhere: Bool {
        switch self {
        case .terminal, .mac, .link: true
        case .open, .setting, .repair, .other: false
        }
    }
}

/// What is left first, then what could be turned on, then what is on. Only the first is unfolded in
/// the chat while something is left.
private struct SetupList: View {
    let page: SetupPage
    let model: SetupModel
    let session: Session
    let size: ThingSize

    private var left: [StepAt] { page.forPerson }
    private var on: [SetupFeature] { page.features.filter { $0.state == .on } }
    private var begun: [SetupFeature] { page.features.filter { $0.state == .part || ($0.state == .off && $0.needed) } }
    private var others: [SetupFeature] { page.features.filter { $0.state == .off && !$0.needed } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let first = left.first {
                MarkedLine(mark: .waits, text: first.step.title, detail: first.feature.title)
                Button("Continue") { model.open() }.buttonStyle(.primary)
            } else if let first = page.leftForLater.first {
                MarkedLine(mark: .off, text: first.step.title, detail: "\(first.feature.title), left for later")
                Button("Continue") { model.openLater() }.buttonStyle(.outline)
            }
            if !page.broken.isEmpty { problems }
            if !begun.isEmpty { features(begun) }
            if !others.isEmpty {
                let title = "\(others.count) more you could use"
                if size == .full || left.isEmpty { section(title, others) } else { Folded(title: title) { features(others) } }
            }
            if !on.isEmpty {
                let title = "\(on.count) on"
                if size == .full { section(title, on) } else { Folded(title: title) { features(on) } }
            }
        }
    }

    private var problems: some View {
        ThingRow(
            title: page.broken.count == 1 ? "1 thing needs a look" : "\(page.broken.count) things need a look", opens: true,
            spokenState: FlowState.waiting.spoken, action: { session.chat.show(ThingRef(.health)) }
        ) { StateDot(state: .waiting) }
    }

    private func section(_ title: String, _ list: [SetupFeature]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: title)
                .font(.subheadline)
                .foregroundStyle(Palette.muted)
                .accessibilityAddTraits(.isHeader)
            features(list)
        }
    }

    private func features(_ list: [SetupFeature]) -> some View {
        ThingRows { ForEach(list) { row($0) } }
    }

    private func row(_ feature: SetupFeature) -> some View {
        ThingRow(
            title: feature.title, detail: feature.standing, opens: feature.hasOpenSteps,
            action: feature.hasOpenSteps ? { model.open(feature.id) } : nil
        ) {
            MarkDot(mark: page.mark(of: feature))
        } trailing: {
            Tip(about: "About \(feature.title)", text: feature.tip)
        }
    }
}

extension SetupPage {
    /// Dashed only while a step of it waits for this person. What they left or never began stays quiet.
    func mark(of feature: SetupFeature) -> SetupMark {
        if forPerson.contains(where: { $0.feature.id == feature.id }) { return .waits }
        return feature.state == .on ? .so : .off
    }
}

extension SetupFeature {
    /// "On", "Off", or how far it is: "1 of 3 steps done".
    var standing: String {
        switch state {
        case .on: "On"
        case .off: "Off"
        case .part: "\(doneCount) of \(steps.count) steps done"
        }
    }
}
