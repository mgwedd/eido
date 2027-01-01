import SwiftUI

/// The copy on this iPhone: asking for one, taking it into use, how it stands, and turning it off.
struct PocketCard: View {
    let session: Session
    @Environment(AwayModel.self) private var away: AwayModel?

    var body: some View {
        if let away { PocketCardBody(session: session, away: away, pocket: away.pocket) }
    }
}

private struct PocketCardBody: View {
    let session: Session
    let away: AwayModel
    let pocket: Pocket
    @State private var problem: String?
    @State private var asksToTurnOff = false

    private static let about =
        "A sealed copy of what eido knows, which only \(Biometry.here.name) opens. It comes straight from your Mac. Your rules decide what is in it, and passwords and sign-in codes never are."

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            picture
            standing
            if let problem { ProblemNote(text: problem) }
            written
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .settles(on: pocket.standing)
        .task(id: session.revision) { await pocket.load() }
        // The passkey on the Mac can come at any moment.
        .task(id: pocket.record.isAsked) {
            while !Task.isCancelled, pocket.record.isAsked {
                try? await Task.sleep(for: .seconds(3))
                guard !Task.isCancelled else { return }
                await pocket.meet(session)
            }
        }
        .confirmationDialog("Turn the copy off?", isPresented: $asksToTurnOff, titleVisibility: .visible) {
            Button("Turn it off", role: .destructive) { run { try await pocket.turnOff(session) } }
        } message: {
            Text("It is erased here at once. What you wrote on this iPhone stays.")
        }
    }

    // MARK: - How it stands

    /// The Mac, the iPhone, and the line between them.
    private var picture: some View {
        VStack(alignment: .leading, spacing: 0) {
            FlowRow(above: nil, below: line) {
                FlowNode(symbol: "laptopcomputer")
            } content: {
                words("Your Mac", onMac)
            }
            FlowRow(above: line, below: nil) {
                FlowNode(symbol: "iphone", state: line)
            } content: {
                words("This iPhone", here)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func words(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: title).foregroundStyle(Palette.ink)
            Text(verbatim: detail).font(.subheadline).foregroundStyle(Palette.muted)
        }
    }

    private var line: FlowState {
        switch pocket.standing {
        case .on: pocket.door == nil ? .done : .stopped
        case .arriving, .asked, .offered: .waiting
        case .off: .waiting
        case .lost: .stopped
        }
    }

    private var onMac: String {
        switch pocket.standing {
        case .off: "Everything eido knows is here"
        case .asked: "Waits for your passkey"
        case .offered, .arriving, .on, .lost: "Makes a new copy as things change"
        }
    }

    private var here: String {
        switch pocket.standing {
        case .off, .asked: "Shows it only while your Mac is there"
        case .offered: "Ready for the copy"
        case .arriving: "Getting the copy"
        case .on:
            [pocket.builtAt.map { PocketWords.age($0) }, PocketWords.size(pocket.bytes)].compactMap { $0 }.joined(separator: ", ")
        case .lost: "The copy no longer opens"
        }
    }

    @ViewBuilder
    private var standing: some View {
        switch pocket.standing {
        case .off(let end): off(end)
        case .asked: asked
        case .offered: offered
        case .arriving: arriving
        case .on: on
        case .lost: lost
        }
    }

    // MARK: - Turning it on

    @ViewBuilder
    private func off(_ end: PocketEnd?) -> some View {
        if let end {
            VStack(alignment: .leading, spacing: 10) {
                Text(verbatim: PocketWords.end(end)).foregroundStyle(Palette.ink)
                Button("OK") { Task { await pocket.endSeen() } }.buttonStyle(.outline)
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text("Read, search and write when your Mac is out of reach.").foregroundStyle(Palette.ink)
                Tip(about: "About the copy", text: Self.about)
            }
        }
        askButton("Ask your Mac for a copy")
    }

    private func askButton(_ title: String, style: EidoButtonStyle = .primary) -> some View {
        WorkButton(title: title, isWorking: pocket.isBusy, style: style, symbol: Biometry.here.symbol) {
            run { try await pocket.ask(session) }
        }
        .tint(style.weight == .primary ? Palette.background : Palette.ink)
        .disabled(pocket.isBusy)
    }

    private var asked: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text("Now allow it on your Mac: open eido there and use your passkey.").foregroundStyle(Palette.ink)
                Tip(about: "About allowing it",
                    text: "An iPhone can't allow itself a copy. You also choose there for how long it opens without your Mac. The request ends after a day.")
            }
            Button("Take it back") { run { try await pocket.turnOff(session) } }.buttonStyle(.outline).disabled(pocket.isBusy)
        }
    }

    private var offered: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Your Mac said yes.").foregroundStyle(Palette.ink)
            WorkButton(title: "Take it into use", isWorking: pocket.isBusy, style: .primary, symbol: Biometry.here.symbol) {
                run { try await pocket.accept() }
            }
            .tint(Palette.background)
            .disabled(pocket.isBusy)
        }
    }

    private var arriving: some View {
        VStack(alignment: .leading, spacing: 10) {
            progress
            outcome
            turnOff
        }
    }

    @ViewBuilder
    private var progress: some View {
        if let progress = pocket.progress, progress.total > 0 {
            ProgressView(value: min(Double(progress.arrived), Double(progress.total)), total: Double(progress.total)) {
                Text(verbatim: "\(PocketWords.size(progress.arrived)) of \(PocketWords.size(progress.total))")
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            }
            .tint(Palette.line)
        }
    }

    // MARK: - In use

    private var on: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let trouble = pocket.door.flatMap({ PocketWords.trouble($0) }) { ProblemNote(text: trouble) }
            if pocket.record.isAsked {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .waiting)
                    Text("You asked for a new one. This one works until your Mac allows it.").foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
            }
            progress
            outcome
            if pocket.missing > 0, pocket.progress == nil {
                Text(pocket.missing == 1 ? "1 part is still to come." : "\(pocket.missing) parts are still to come.").modifier(Aside())
            }
            ThingRows {
                if let days = pocket.record.copy?.offer.maxAgeDays {
                    SettingRow(
                        title: "Opens without your Mac", value: "for \(PocketWords.days(days))",
                        tip: "After that long without your Mac it stays closed until the two meet again. You choose the days on your Mac.")
                }
                if let met = pocket.record.copy?.lastContact {
                    SettingRow(title: "Last met your Mac", value: PocketWords.sentence(met))
                }
                SettingRow(
                    title: "Only you", value: Biometry.here.name,
                    tip: "Set \(Biometry.here.name) up anew, and this copy never opens again: you ask for a new one. What you wrote here and your Mac does not have yet is lost then.")
            }
            if pocket.door == nil {
                Button("Look through the copy") { Task { await away.open(.asked) } }.buttonStyle(.primary).disabled(pocket.isBusy)
                if session.isDemo {
                    Button("See it with your Mac away") { Task { await away.open(.macIsAway) } }
                        .buttonStyle(.outline)
                        .disabled(pocket.isBusy)
                }
            }
            if let trouble = away.trouble, !away.isOpen { Text(verbatim: trouble).foregroundStyle(Palette.secondary) }
            turnOff
        }
    }

    @ViewBuilder
    private var outcome: some View {
        if let said = PocketWords.outcome(pocket.outcome, missing: pocket.missing) {
            if said.isProblem { ProblemNote(text: said.text) } else { Text(verbatim: said.text).modifier(Aside()) }
            if pocket.outcome == .unknownTicket, !pocket.record.isAsked { askButton("Ask for a new one", style: .outline) }
        }
    }

    private var turnOff: some View {
        Button("Turn it off") { asksToTurnOff = true }.buttonStyle(.quiet).padding(.leading, -10).disabled(pocket.isBusy)
    }

    private var lost: some View {
        VStack(alignment: .leading, spacing: 12) {
            ProblemNote(text: PocketWords.lost, detail: "Nothing on your Mac is lost.")
            askButton("Ask your Mac for a new one")
            turnOff
        }
    }

    // MARK: - What was written here

    @ViewBuilder
    private var written: some View {
        if pocket.outbox.count > 0 {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: "What you wrote here")
                OutboxSummary(outbox: pocket.outbox) { session.chat.show(ThingRef(.pocket, ["show": "outbox"])) }
            }
        }
    }

    private func run(_ step: @escaping @MainActor () async throws -> Void) {
        problem = nil
        Task {
            do {
                try await step()
            } catch let refused as ControlProblem {
                problem = refused.message
            } catch APIError.unreachable {
                problem = LoadProblem.offline.message
            } catch {
                problem = PocketWords.trouble(error)
            }
        }
    }
}

/// What was written on this iPhone, over the chat. It is there also when the copy is not.
struct PocketOutboxCard: View {
    @Environment(AwayModel.self) private var away: AwayModel?

    var body: some View {
        if let away { AwayOutboxPage(away: away, isAlone: true).thingTitle("What you wrote here") }
    }
}

/// The one thing of the copy that the owner should hear of in the chat.
enum PocketNews: Equatable, Sendable {
    /// The Mac does not answer, and the copy can stand in for it.
    case away
    /// What was written here can't be opened any more.
    case lost
    /// So many wait here for a Face ID to go out.
    case unsent(Int)
    /// The Mac has answered something, and not as the owner meant it.
    case needsLook
    /// The Mac allowed a copy, which one Face ID takes into use.
    case allowed

    @MainActor
    static func of(_ pocket: Pocket, isOffline: Bool) -> PocketNews? {
        let outbox = pocket.outbox
        if isOffline { return pocket.standing != .lost && pocket.door == nil ? .away : nil }
        if outbox.isLost { return .lost }
        if outbox.pending > 0, !outbox.isOpen { return .unsent(outbox.pending) }
        if outbox.entries.contains(where: \.needsLook) { return .needsLook }
        return pocket.standing == .offered ? .allowed : nil
    }

    var text: String {
        switch self {
        case .away: "Can't reach your Mac"
        case .lost: "What you wrote here can't be opened"
        case .unsent(let count): count == 1 ? "1 thing you wrote here to send" : "\(count) things you wrote here to send"
        case .needsLook: "Something you wrote here needs a look"
        case .allowed: "Your Mac allowed the copy"
        }
    }

    var button: String {
        switch self {
        case .away: "Open the copy"
        case .unsent: "Send"
        case .lost, .needsLook, .allowed: "Look"
        }
    }
}

/// Says that over the box to write in, with the one thing to do about it.
struct PocketStrip: View {
    let session: Session
    @Environment(AwayModel.self) private var away: AwayModel?
    @State private var isWorking = false

    var body: some View {
        if let away, let news = PocketNews.of(away.pocket, isOffline: session.waiting.problem == .offline) {
            VStack(alignment: .leading, spacing: 0) {
                RowOrStack(stackSpacing: 0, spreads: true) {
                    HStack(spacing: 10) {
                        StateDot(state: news == .away || news == .lost ? .stopped : .waiting)
                        Text(verbatim: news.text).font(.subheadline).foregroundStyle(Palette.secondary)
                    }
                    .accessibilityElement(children: .combine)
                    Button(news.button) { act(on: news, away) }.buttonStyle(.quiet).disabled(isWorking)
                }
                if news == .away, let trouble = away.trouble {
                    Text(verbatim: trouble).font(.footnote).foregroundStyle(Palette.secondary)
                }
            }
            .padding(.horizontal, 16)
        }
    }

    private func act(on news: PocketNews, _ away: AwayModel) {
        isWorking = true
        Task {
            defer { isWorking = false }
            switch news {
            case .away: await away.open(.macIsAway)
            case .unsent:
                // A Face ID that was turned away leaves them where they are.
                guard (try? await away.pocket.outbox.open()) != nil else { return }
                await away.send()
                session.changed()
            case .lost, .needsLook: session.chat.show(ThingRef(.pocket, ["show": "outbox"]))
            case .allowed: session.chat.open(ThingRef(.pocket))
            }
        }
    }
}
