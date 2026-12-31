import SwiftUI

/// The version of eido that runs on the Mac, a newer one with what it changes, and the update while it
/// runs.
struct UpdateCard: View {
    let session: Session
    let size: ThingSize

    private var model: UpdateModel { session.update }

    private struct Reading: Equatable {
        let revision: Int
        let round: Int
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if model.watch.isFollowing, model.loader.problem != .refused {
                UpdateProgress(model: model)
            } else if model.loader.value == nil, model.isKeeperAway {
                MarkedLine(
                    mark: .stopped, text: "The part that keeps eido running is not answering on your Mac.",
                    isHeadline: false)
                LookInTerminal()
                Button("Retry") { model.readNow() }.buttonStyle(.outline)
            } else {
                Loaded(loader: model.loader) { update in standing(update) }
            }
            Text("The iPhone app updates separately, through the App Store or TestFlight.").modifier(Aside())
        }
        .task(id: Reading(revision: session.revision, round: model.round)) {
            await readAgain({ await model.read() }, wait: { model.wait(after: $0) })
        }
        .onChange(of: model.loader.value?.offer, initial: true) { model.followOffer() }
        .thingTitle(model.title)
    }

    @ViewBuilder
    private func standing(_ update: EidoUpdate) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            if let ending = model.ending { UpdateEnding(last: ending, model: model, session: session, size: size) }
            if model.ending?.result != "stuck" {
                UpdateStanding(update: update, model: model, session: session, size: size)
            }
        }
    }
}

// MARK: While it runs

/// Where the update is, and that being away is a part of it.
private struct UpdateProgress: View {
    let model: UpdateModel

    /// Longer away than this is not the plan any more.
    private static let long: TimeInterval = 5 * 60

    var body: some View {
        TimelineView(.periodic(from: .now, by: 15)) { context in
            VStack(alignment: .leading, spacing: 14) {
                MarkedLine(mark: .busy, text: headline, detail: detail(now: context.date))
                if let line { line }
                if isLong(now: context.date) { LookInTerminal() }
            }
        }
        .onChange(of: headline, initial: true) { _, said in AccessibilityNotification.Announcement(said).post() }
    }

    private var run: EidoUpdate.Run? {
        if case .running(let run, _) = model.watch { run } else { nil }
    }

    private var headline: String {
        if let run { return UpdateWords.phase(run.phase) }
        if case .asked(at: _, isSure: false, lastAt: _) = model.watch {
            return "No answer came back. Checking whether the update started"
        }
        return "Approved. Waiting for the update to start"
    }

    private func detail(now: Date) -> String? {
        if model.awaySince == nil { return run.map { "Version \(UpdateWords.short($0.commit))" } }
        if model.isUnreadable {
            return "eido answers again, in a way this app can't read. Look for a newer app in the App Store or TestFlight."
        }
        return isLong(now: now)
            ? "No answer from eido for a while. This takes longer than it should."
            : "No answer from eido right now. It is away for about a minute while it restarts, and this comes back by itself."
    }

    private func isLong(now: Date) -> Bool {
        model.awaySince.map { now.timeIntervalSince($0) >= Self.long } ?? false
    }

    /// Nothing while eido goes back: that is outside the line.
    private var line: StepsLine? {
        guard let run, let place = UpdateWords.phases.firstIndex(of: run.phase) else { return nil }
        let marks = UpdateWords.phases.indices.map { (index: Int) -> SetupMark in
            index < place ? .so : index == place ? .busy : .off
        }
        return StepsLine(marks: marks, spoken: "Part \(place + 1) of \(UpdateWords.phases.count)")
    }
}

// MARK: How it ended

private struct UpdateEnding: View {
    let last: EidoUpdate.Last
    let model: UpdateModel
    let session: Session
    let size: ThingSize

    private var problem: SetupProblem? { model.problem(of: last) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            MarkedLine(
                mark: problem.map { SetupMark($0.level) } ?? UpdateWords.mark(last.result),
                text: problem?.says ?? UpdateWords.ending(last.result),
                detail: problem?.means ?? UpdateWords.cost(last))
            if last.result == "installed" {
                Text(verbatim: "From \(UpdateWords.short(last.from)) to \(UpdateWords.short(last.commit))").modifier(Aside())
            }
            // A next step that opens this very card is none.
            if let fix = problem?.fix, !fix.opensUpdate {
                SetupActionView(action: fix, session: session, feature: "updates", taken: model.readNow)
            }
            // Of a version that is not in, nothing is new here.
            if last.result == "installed" { NewsList(news: last.news, size: size) }
        }
    }
}

extension SetupAction {
    fileprivate var opensUpdate: Bool {
        if case .open(label: _, thing: "update", params: _) = self { true } else { false }
    }
}

// MARK: How it stands

private struct UpdateStanding: View {
    let update: EidoUpdate
    let model: UpdateModel
    let session: Session
    let size: ThingSize

    private var isLooking: Bool { model.work == .looking || update.looking }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let state { state }
            version
            if model.watch == .notStarted {
                ProblemNote(text: "The update did not start. Your Mac shows none running.")
            }
            if let again = UpdateWords.lastTime(update) { Text(verbatim: again).foregroundStyle(Palette.ink) }
            if let offer = update.offer { UpdateOffer(offer: offer, size: size) }
            if let blocked = update.blocked { why(blocked) }
            if update.offer == nil, let wentBackFrom = update.wentBackFrom { wentBack(wentBackFrom) }
            if let offer = update.offer, update.blocked == nil { approve(offer) } else { look }
            if let note = model.note {
                if note.isProblem { ProblemNote(text: note.text) } else { Text(verbatim: note.text).modifier(Aside()) }
            }
        }
    }

    /// The card's title says the rest.
    private var state: MarkedLine? {
        switch UpdateModel.standing(update) {
        case .some(.looking): MarkedLine(mark: .busy, text: "Looking for updates", isHeadline: false)
        case .some(.problem(let text)): MarkedLine(mark: .off, text: text, isHeadline: false)
        default: nil
        }
    }

    @ViewBuilder
    private var version: some View {
        if let offer = update.offer {
            HStack(spacing: 2) {
                Text(verbatim: "From \(UpdateWords.short(offer.from)) to \(UpdateWords.short(offer.commit))")
                    .monospacedDigit()
                    .foregroundStyle(Palette.ink)
                Tip(about: "The two versions in full", text: "From \(offer.from) to \(offer.commit)")
            }
        } else {
            VStack(alignment: .leading, spacing: 2) {
                if let running = update.running {
                    let since = when(running.since, ", since ")
                    Text(verbatim: "Your Mac runs version \(UpdateWords.short(running.commit))\(since)").modifier(Aside())
                }
                if let looked = update.lookedAt { Text(verbatim: when(looked, "Looked ")).modifier(Aside()) }
            }
        }
    }

    private func when(_ stamp: String?, _ words: String) -> String {
        guard let date = stamp.flatMap(ISODate.parse) else { return "" }
        return words + date.formatted(date: .abbreviated, time: .shortened)
    }

    /// Why eido can't install by itself, and the one thing to do about it.
    @ViewBuilder
    private func why(_ blocked: String) -> some View {
        if let problem = model.problem(blocking: blocked) {
            MarkedLine(mark: .waits, text: problem.says, detail: problem.means, isHeadline: false)
            if let fix = problem.fix { SetupActionView(action: fix, session: session, feature: "updates", taken: model.readNow) }
        } else {
            MarkedLine(mark: .waits, text: "Your Mac can't install updates by itself now.", isHeadline: false)
        }
    }

    private func approve(_ offer: EidoUpdate.Offer) -> some View {
        WorkButton(
            title: "Install \(UpdateWords.short(offer.commit))", isWorking: model.work == .approving, style: .primaryWide,
            symbol: Biometry.here.symbol
        ) {
            Task { await model.approve(offer) }
        }
        .disabled(!model.canInstall)
        .task(id: offer.id) { await model.renew(offer) }
    }

    private func wentBack(_ commit: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: "eido went back from version \(UpdateWords.short(commit)), so it is not offered again by itself. A newer one will be.")
                .modifier(Aside())
            Button("Try it again") { Task { await model.offerAgain() } }
                .buttonStyle(.outline)
                .disabled(isLooking || model.work != nil)
        }
    }

    private var look: some View {
        WorkButton(
            title: update.wentBackFrom != nil && update.offer == nil
                ? "Look for a newer one" : update.lookedAt == nil ? "Look for updates" : "Look again",
            isWorking: isLooking, style: .outline
        ) {
            Task { await model.look() }
        }
        .disabled(isLooking || model.work != nil)
    }
}

/// What the newer version changes, what is left for the owner to do after it, and what to know first.
private struct UpdateOffer: View {
    let offer: EidoUpdate.Offer
    let size: ThingSize

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            NewsList(news: offer.news, size: size)
            smaller
            if !offer.macSteps.isEmpty { afterwards }
            BeforeYouPress(lines: UpdateWords.before(offer))
        }
    }

    @ViewBuilder
    private var smaller: some View {
        let count = offer.details.count + offer.more
        if count > 0 {
            Folded(title: count == 1 ? "1 smaller change" : "\(count) smaller changes") {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(offer.details.enumerated()), id: \.offset) { _, line in
                        Text(verbatim: line).modifier(Aside())
                    }
                    if offer.more > 0 { Text(verbatim: "and \(offer.more) more").modifier(Aside()) }
                }
            }
        }
    }

    private var afterwards: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Afterwards, for you")
                .font(.subheadline)
                .foregroundStyle(Palette.muted)
                .accessibilityAddTraits(.isHeader)
            ForEach(Array(offer.macSteps.enumerated()), id: \.offset) { _, step in
                MarkedLine(mark: .waits, text: step, isHeadline: false)
            }
        }
    }
}

/// What is new, in plain words. In the chat the first few are enough to decide; the rest is one tap
/// away, and so is what each one means.
private struct NewsList: View {
    let news: [EidoUpdate.News]
    let size: ThingSize

    private static let inCard = 6

    /// In the order the groups show them, so the fold takes from the end.
    private var ordered: [EidoUpdate.News] { UpdateWords.groups(news).flatMap(\.items) }

    var body: some View {
        if !news.isEmpty {
            let first = size == .full ? ordered : Array(ordered.prefix(Self.inCard))
            let rest = Array(ordered.dropFirst(first.count))
            VStack(alignment: .leading, spacing: 10) {
                groups(first)
                if !rest.isEmpty { Folded(title: "\(rest.count) more") { groups(rest) } }
            }
        }
    }

    private func groups(_ news: [EidoUpdate.News]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(UpdateWords.groups(news), id: \.title) { group in
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: group.title)
                        .font(.subheadline)
                        .foregroundStyle(Palette.muted)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(Array(group.items.enumerated()), id: \.offset) { _, item in row(item) }
                }
            }
        }
    }

    @ViewBuilder
    private func row(_ item: EidoUpdate.News) -> some View {
        if size == .full {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: item.title).foregroundStyle(Palette.ink)
                Text(verbatim: item.text).modifier(Aside())
            }
            .accessibilityElement(children: .combine)
        } else {
            HStack(spacing: 2) {
                Text(verbatim: item.title).foregroundStyle(Palette.ink)
                Tip(about: "About: \(item.title)", text: item.text)
            }
        }
    }
}
