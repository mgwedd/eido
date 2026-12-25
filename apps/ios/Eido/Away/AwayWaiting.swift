import SwiftUI

/// What waited for a yes when the copy was made, on the copy's first page.
struct AwayWaitingCard: View {
    let list: PocketWaitingList?
    let away: AwayModel

    private static let most = 4

    var body: some View {
        if let list, !list.items.isEmpty || list.leftOut + list.onMac > 0 {
            AwayCard(title: "Waiting when you left") {
                AwayWaitingRows(list: list, away: away, most: Self.most)
                if list.items.count > Self.most {
                    Button("Show all \(list.items.count)") { away.path.append(.waiting) }.buttonStyle(.outline)
                }
            }
        }
    }
}

struct AwayWaitingPage: View {
    let away: AwayModel
    let library: PocketLibrary

    var body: some View {
        ScrollView {
            AwayReading(library: library, what: "waiting", read: { try await $0.waiting() }) { list in
                if let list {
                    AwayWaitingRows(list: list, away: away, most: .max)
                } else {
                    EmptyNote(text: "Your Mac could not add what waits to this copy.")
                }
            }
            .padding(20)
        }
    }
}

private struct AwayWaitingRows: View {
    let list: PocketWaitingList
    let away: AwayModel
    let most: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ThingRows {
                ForEach(list.items.prefix(most)) { item in row(item) }
            }
            if list.onMac > 0 {
                Text(list.onMac == 1 ? "1 more can only be decided on your Mac." : "\(list.onMac) more can only be decided on your Mac.")
                    .modifier(Aside())
            }
            if list.leftOut > 0 {
                Text(list.leftOut == 1 ? "1 more waits there that is not in the copy." : "\(list.leftOut) more wait there that are not in the copy.")
                    .modifier(Aside())
            }
        }
    }

    private func row(_ item: PocketWaiting) -> some View {
        let isAnswered = away.pocket.outbox.isDecided(item.intentId)
        let title = item.approval.flatMap { ApprovalContent($0)?.title } ?? ApprovalWords.action(item.kind)
        return ThingRow(
            title: title, detail: isAnswered ? "Answered here, not on your Mac yet" : ApprovalWords.describe(item.kind),
            opens: true, spokenState: isAnswered ? "Answered here" : FlowState.waiting.spoken,
            action: { away.path.append(.decide(item.intentId)) }
        ) {
            StateDot(state: isAnswered ? .done : .waiting, isOpen: isAnswered)
        }
    }
}

// MARK: - One of them

/// Finds the proposal in the open copy and shows it.
struct AwayDecidePage: View {
    let intent: String
    let away: AwayModel
    let library: PocketLibrary

    var body: some View {
        AwayReading(
            library: library, what: intent, inset: 20,
            read: { library in try await library.waiting()?.items.first { $0.intentId == intent } }
        ) { item in
            if let item {
                AwayDecideView(item: item, away: away, library: library).id(item.intentId)
            } else {
                EmptyNote(text: "This is not in the newer copy, so it no longer waits.").padding(20)
            }
        }
    }
}

/// The app's own approval, read from the copy. Approving signs here, and the Mac does it once the two
/// meet; until then nothing has happened, and the page says so.
private struct AwayDecideView: View {
    let item: PocketWaiting
    let away: AwayModel
    let library: PocketLibrary
    @State private var decision: AwayDecision
    @State private var reading: ApprovalReading?
    @State private var isTurningDown = false

    init(item: PocketWaiting, away: AwayModel, library: PocketLibrary) {
        self.item = item
        self.away = away
        self.library = library
        _decision = State(initialValue: AwayDecision(item, pocket: away.pocket))
    }

    private var state: FlowState { decision.step == .turnedDown ? .stopped : .waiting }

    var body: some View {
        ReadingPage(place: reading?.id ?? "") {
            if let reading {
                ApprovalReader(reading: reading) { self.reading = nil }
            } else {
                page
            }
        } foot: {
            foot
        }
        .task(id: ObjectIdentifier(library)) { await decision.readOriginal(in: library) }
        .onChange(of: item) { _, fresh in
            // A newer copy says something else of it, so it is read again before it can be approved.
            guard decision.step == .ready else { return }
            decision = AwayDecision(fresh, pocket: away.pocket)
            reading = nil
            Task { await decision.readOriginal(in: library) }
        }
        .onChange(of: decision.step) { _, step in say(step) }
        .onChange(of: decision.problem) { _, problem in
            if let problem { AccessibilityNotification.Announcement(problem).post() }
        }
        .sheet(isPresented: $isTurningDown) {
            TurnDownSheet { reason in
                isTurningDown = false
                Task { await decision.turnDown(reason) }
            }
            .demoMark(away.isDemo)
        }
    }

    // MARK: - The page

    @ViewBuilder
    private var page: some View {
        VStack(alignment: .leading, spacing: 22) {
            Text(verbatim: ApprovalWords.question(item.kind))
                .font(.title2.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let approval = item.approval {
                if let injection = approval.prepared.injection { ApprovalFlag(reasons: injection.reasons) }
                if let content = decision.content {
                    ApprovalBody(
                        content: content, names: ApprovalNames().unless(decision.facts), state: state, calendar: .copy(library),
                        original: decision.original
                    ) { reading = $0 }
                    if decision.lacksOriginal, content.message?.original?.use == .answered {
                        Text("The email this answers is not in the copy.").modifier(Aside())
                    }
                } else if item.kind != "confirm.field" {
                    ApprovalLongText(reading: ApprovalReading(
                        id: "raw", title: "As it was sent", text: ApprovalText.visible(approval.prepared.payload))
                    ) { reading = $0 }
                }
                if let facts = decision.facts { ApprovalFactsView(facts: facts) { reading = $0 } }
                ApprovalOrigin(approval: approval, waited: nil, session: nil)
            } else {
                Text("eido could not check this one, so it is not shown.").foregroundStyle(Palette.secondary)
            }
        }
    }

    // MARK: - The foot

    private var foot: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let problem = decision.problem { note(problem, state: .stopped) }
            switch decision.step {
            case .ready: ready
            case .approved:
                ending(
                    "Approved on this iPhone. Nothing has happened yet: your Mac does it when the two meet.", state: .waiting)
            case .turnedDown:
                ending("Turned down on this iPhone. It waits on your Mac until the two meet.", state: .waiting)
            case .answered:
                ending("You answered this here. Your Mac does not have the answer yet.", state: .waiting)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.background)
        .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true) }
    }

    @ViewBuilder
    private var ready: some View {
        if let facts = decision.facts {
            ApprovalNotesView(facts: facts)
            ApprovalReach(text: facts.name)
            if let content = decision.content { ApprovalReach(text: facts.reach(content)) }
        }
        if let limit = decision.limit { note(limit, state: .waiting) }
        if decision.isWhole {
            Text(verbatim: later).font(.subheadline).foregroundStyle(Palette.muted)
        }
        RowOrStack(stackAlignment: .center, lastOnTop: true) {
            Button("Turn down") { isTurningDown = true }
                .buttonStyle(EidoButtonStyle(weight: decision.isWhole ? .outline : .primary, wide: !decision.isWhole))
                .disabled(!decision.canTurnDown)
            if decision.isWhole {
                WorkButton(
                    title: "Approve", isWorking: decision.isWorking, style: .primaryWide, symbol: Biometry.here.symbol
                ) {
                    Task { await approve() }
                }
                .tint(Palette.background)
                .disabled(!decision.canApprove)
                .accessibilityHint("Asks for \(Biometry.here.name). Your Mac does it later.")
            }
        }
    }

    /// What Approve comes to here, and until when it can.
    private var later: String {
        let promise = ApprovalWords.isSend(item.kind) ? "Nothing is sent until your Mac is back." : "Nothing changes until your Mac is back."
        guard let end = item.lapsesAt else { return promise }
        // This iPhone's clock decides nothing.
        guard end > Date() else { return "\(promise) Its time may be up by then." }
        return "\(promise) It counts until \(PocketWords.moment(end))."
    }

    private func approve() async {
        await decision.approve()
        if decision.step == .approved, away.isMacThere { await away.send() }
    }

    private func note(_ text: String, state: FlowState) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: state)
            Text(verbatim: text).foregroundStyle(state == .stopped ? Palette.stopped : Palette.ink)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func ending(_ text: String, state: FlowState) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            EndingNote(text: text, state: state)
            Button("See what you wrote here") { away.path.append(.outbox) }.buttonStyle(.outlineWide)
            Button("Done") { if !away.path.isEmpty { away.path.removeLast() } }.buttonStyle(.primaryWide)
        }
    }

    private func say(_ step: AwayDecision.Step) {
        let said: String? = switch step {
        case .approved: "Approved on this iPhone. Nothing has happened yet."
        case .turnedDown: "Turned down on this iPhone."
        case .answered: "You answered this here before."
        case .ready: nil
        }
        if let said { AccessibilityNotification.Announcement(said).post() }
    }
}
