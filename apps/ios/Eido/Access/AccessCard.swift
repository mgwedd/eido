import SwiftUI

/// Who gets what. It starts from one thing in the owner's life and shows each party with how much it
/// sees and what it may do. In the chat it is a picture; at full size each rule can be changed.
///
/// `review` "1" opens what the newest defaults would open; `thing` and `party` open one rule.
struct AccessCard: View {
    let session: Session
    let size: ThingSize
    private let asksReview: Bool
    /// It was opened on one rule, which is then brought into view.
    private let opensRule: Bool
    @State private var model: AccessModel
    /// The owner put the newest defaults off to look at the rules.
    @State private var isPutOff: Bool
    @State private var isPlanShown = false

    init(session: Session, params: [String: String], size: ThingSize) {
        self.session = session
        self.size = size
        asksReview = params["review"] == "1"
        opensRule = params["thing"] != nil
        _isPutOff = State(initialValue: params["thing"] != nil)
        _model = State(initialValue: AccessModel(
            session: session, thing: params["thing"], party: params["thing"] == nil ? nil : params["party"] ?? "claude"))
    }

    var body: some View {
        Group {
            switch size {
            case .card: content
            case .full:
                ScrollViewReader { page in
                    ScrollView { content.padding(20) }
                        .safeAreaInset(edge: .bottom, spacing: 0) { if model.plan != nil { foot } }
                        .onChange(of: model.sheet == nil) {
                            if opensRule { page.scrollTo(Self.picture, anchor: .top) }
                        }
                        .onChange(of: model.jumps) { page.scrollTo(Self.picture, anchor: .top) }
                }
            }
        }
        .reads(model.loader, in: session)
        .onChange(of: model.sheet?.hash) { model.settle() }
        .sheet(isPresented: $isPlanShown) { AccessPlanView(model: model, isDemo: session.isDemo) }
    }

    /// The thing and its parties, on the page.
    fileprivate static let picture = "picture"

    private var content: some View {
        Loaded(loader: model.loader) { read in
            switch read {
            case .rules(let sheet): rules(sheet)
            case .appTooOld: Self.older("eido on your Mac is newer than this app. Update the app to see who gets what.")
            case .macTooOld: Self.older("eido on your Mac is older than this app. Update it to see who gets what.")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private static func older(_ text: String) -> some View { MarkedLine(mark: .off, text: text, isHeadline: false) }

    @ViewBuilder
    private func rules(_ sheet: AccessSheet) -> some View {
        if size == .full, !isPutOff, asksReview ? !sheet.offers.isEmpty : sheet.asksForAnswer {
            AccessDefaults(sheet: sheet, model: model, showPlan: { isPlanShown = true }, skip: { isPutOff = true })
        } else {
            VStack(alignment: .leading, spacing: 22) {
                if asksReview, sheet.offers.isEmpty, sheet.isVerified, model.note == nil {
                    MarkedLine(mark: .so, text: "Nothing new to open.", isHeadline: false)
                }
                AccessOverview(
                    sheet: sheet, model: model, session: session, size: size, showPlan: { isPlanShown = true },
                    review: {
                        if size == .full { isPutOff = false } else { session.chat.show(ThingRef(.access, ["review": "1"])) }
                    })
            }
        }
    }

    /// What waits to be looked at and saved, always in reach.
    private var foot: some View {
        RowOrStack(spacing: 10, stackSpacing: 8) {
            Button("Undo") { model.discard() }.buttonStyle(.outline)
            Button("See what this does") { isPlanShown = true }.buttonStyle(.primaryWide)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.background)
        .overlay(alignment: .top) { Rectangle().fill(Palette.border).frame(height: 1) }
    }
}

/// The rules: the main dial, one thing to start from, and each party beside it.
private struct AccessOverview: View {
    let sheet: AccessSheet
    let model: AccessModel
    let session: Session
    let size: ThingSize
    let showPlan: () -> Void
    let review: () -> Void

    private var book: AccessBook { model.book ?? sheet.book }
    private var isFull: Bool { size == .full }

    var body: some View {
        let book = self.book
        let thing = model.shownThing(in: book)
        VStack(alignment: .leading, spacing: 22) {
            notes
            AccessDialView(
                book: book, was: sheet.book.dial, turn: turning(book))
            if isFull { AccessSuggestions(sheet: sheet, model: model) }
            VStack(alignment: .leading, spacing: 12) {
                AccessAreas(book: book, chosen: thing, choose: { model.show($0.thing, in: $0, party: model.party) })
                if isFull, !book.extras.isEmpty { extras(book) }
            }
            AccessParties(
                book: book, thing: thing, area: model.area, opened: isFull ? model.party : nil,
                look: { model.look(in: $0) }, open: { open(thing, for: $0) }
            ) { party in
                AccessRuleView(
                    book: book, saved: sheet.book, pair: AccessPair(thing: thing, party: party.id), area: model.area,
                    party: party, carried: !sheet.carried.isEmpty, edit: { model.edit($0) },
                    stop: { next in
                        model.edit(next)
                        if model.plan != nil { showPlan() }
                    })
            }
            .id(AccessCard.picture)
            if isFull {
                AccessOwnRules(book: book, open: { line in
                    model.jump(to: line.pair, in: book.parts(line.thing)?.areas.first)
                })
                Text("New rules, people and topics are added in eido on your Mac.").modifier(Aside())
                if let signed = sheet.signed, sheet.book.puttingBack(signed) != sheet.book, model.plan == nil {
                    Button("Put back what you closed") {
                        model.edit(sheet.book.puttingBack(signed))
                        showPlan()
                    }
                    .buttonStyle(.outline)
                }
                AccessPromises(session: session)
            }
        }
    }

    /// In the chat the dial is a picture.
    private func turning(_ book: AccessBook) -> ((Int) -> Void)? {
        guard isFull else { return nil }
        return { dial in
            var next = book
            next.dial = dial
            model.edit(next)
        }
    }

    private func open(_ thing: String, for party: String) {
        guard isFull else {
            session.chat.show(ThingRef(.access, ["thing": thing, "party": party]))
            return
        }
        model.party = model.party == party ? nil : party
    }

    @ViewBuilder
    private var notes: some View {
        if !sheet.isVerified {
            ProblemNote(text: "eido couldn\u{2019}t check your rules, so nothing leaves your Mac and it asks before every step. Set what you want, then sign.", isWarning: true)
        }
        if let note = model.note { AccessNoteView(note: note, model: model) }
        if sheet.asksForAnswer {
            VStack(alignment: .leading, spacing: 8) {
                MarkedLine(
                    mark: .waits, text: AccessLeftovers.stopped(sheet.stopped) ?? "New defaults for \(AccessDefaults.names(sheet)) wait for your answer.",
                    isHeadline: false)
                Button("Choose", action: review).buttonStyle(.outline)
            }
        }
        if !sheet.carried.isEmpty { carried }
    }

    /// Changes to to-dos that still do as an earlier setting said, though the rule says less. Without
    /// this the rule would read as if it were the whole answer.
    private var carried: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach([2, 1], id: \.self) { act in
                let kinds = sheet.carried.filter { $0.act == act }.map { ApprovalWords.action($0.kind).lowercased() }
                if !kinds.isEmpty {
                    let does = act == 2 ? "Claude still does these without asking, as you set before" : "Claude can still ask to do these, as you set before"
                    Text(verbatim: "\(does): \(kinds.joined(separator: ", ")).")
                        .foregroundStyle(Palette.ink)
                }
            }
            if isFull {
                Button("Stop these") {
                    var next = sheet.book
                    next.linesOnly = true
                    model.edit(next)
                    showPlan()
                }
                .buttonStyle(.outline)
            }
        }
    }

    private func extras(_ book: AccessBook) -> some View {
        Menu {
            ForEach(book.extras, id: \.self) { thing in
                Button { model.show(thing, in: book.parts(thing)?.areas.first) } label: { Text(verbatim: book.name(thing)) }
            }
        } label: {
            Label("People and topics", systemImage: "person.2")
                .font(.subheadline)
                .foregroundStyle(Palette.ink)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .overlay { Capsule().strokeBorder(Palette.controlBorder) }
                .contentShape(Capsule())
        }
    }
}

/// Every rule the owner drew, each a way to it.
private struct AccessOwnRules: View {
    let book: AccessBook
    let open: (AccessLine) -> Void
    @State private var showsAll = false

    private static let folded = 5

    var body: some View {
        if !book.lines.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: "Your rules")
                ThingRows {
                    ForEach(showsAll ? book.lines : Array(book.lines.prefix(Self.folded)), id: \.pair) { line in row(line) }
                }
                if book.lines.count > Self.folded {
                    Button(showsAll ? "Show less" : "Show all \(book.lines.count)") { showsAll.toggle() }.buttonStyle(.quiet)
                }
            }
        }
    }

    private func row(_ line: AccessLine) -> some View {
        let place = book.place(line.thing, in: book.parts(line.thing)?.areas.first ?? .email)
        let level = book.decision(at: place, for: line.party).level
        let party = AccessParty.all(in: book).first { $0.id == line.party }
        return ThingRow(
            title: book.ruleName(line.pair), detail: AccessWords.short(level, place.area, reads: party?.reads ?? true),
            opens: true, action: { open(line) }
        ) {
            AccessRing(level: level, symbol: party.map { AccessWords.symbol($0) } ?? "cloud", size: 30)
        }
    }
}

/// What eido suggests from the owner's own answers. Taking one only fills in the change.
private struct AccessSuggestions: View {
    let sheet: AccessSheet
    let model: AccessModel

    var body: some View {
        if !sheet.suggestions.isEmpty {
            ThingRows {
                ForEach(sheet.suggestions) { suggestion in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(verbatim: ApprovalWords.describe(suggestion.kind)).font(.footnote).foregroundStyle(Palette.muted)
                        Text(verbatim: Self.words(suggestion)).foregroundStyle(Palette.ink)
                        RowOrStack(spacing: 8, stackSpacing: 8) {
                            Button("Change the rule") { model.take(suggestion) }.buttonStyle(.outline)
                            Button("No thanks") { Task { await model.decline(suggestion) } }.buttonStyle(.quiet)
                        }
                    }
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    static func words(_ suggestion: AccessSheet.Suggestion) -> String {
        if suggestion.suggests == "relax" {
            return "You approved the last \(suggestion.answers). Let these run without asking?"
        }
        return "You turned down the last \(suggestion.answers). \(suggestion.line.act == 0 ? "Stop them?" : "Ask you every time?")"
    }
}

/// What holds whatever the rules say.
private struct AccessPromises: View {
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                PartTitle(text: "Always, whatever you set")
                Tip(about: "About passwords and codes",
                    text: "eido hides the passwords and codes it finds. It can miss one, so keep your passwords in a password manager.")
            }
            ForEach(Self.promises, id: \.self) { promise in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    StateDot(state: .done)
                    Text(verbatim: promise).foregroundStyle(Palette.ink)
                }
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
            }
            PasswordRemindersOff(session: session)
        }
    }

    private static let promises = [
        "Passwords and codes stay hidden", "Opening takes \(Biometry.here.name) or a passkey", "An agent can\u{2019}t loosen its own rules",
    ]
}
