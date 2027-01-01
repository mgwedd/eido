import Foundation
import Observation

/// The rules in force and what the gate says beside them (`GateAccessView`).
struct AccessSheet: Equatable, Sendable {
    struct Suggestion: Equatable, Identifiable, Sendable {
        let id: String
        let suggests: String
        let kind: String
        let answers: Int
        let line: AccessLine
    }

    /// A change to to-dos that still does as a setting older than the rules said.
    struct Carried: Equatable, Sendable {
        let kind: String
        let act: Int
    }

    let book: AccessBook
    /// What a change names as the rules it takes the place of.
    let hash: String
    /// False when the stored rules failed their check. Then nothing leaves the Mac.
    let isVerified: Bool
    /// The owner has signed rules of their own, or answered the newest defaults.
    let isChosen: Bool
    let needsReview: Bool
    /// No assistant is linked and the owner chose nothing: the defaults can be looked at, but nothing
    /// waits for an answer.
    let isForNobody: Bool
    let suggestions: [Suggestion]
    let carried: [Carried]
    /// The rules from before something was closed since, when it was.
    let signed: AccessBook?
    let isAnythingWaiting: Bool
    let stopped: [String]
    let off: [String]

    /// What the newest defaults would open, while the owner has not answered.
    var offers: [AccessOffer] { needsReview && isVerified ? book.offers(isChosen: isChosen) : [] }
    /// The owner is asked to answer them.
    var asksForAnswer: Bool { !isForNobody && !offers.isEmpty }
}

/// What reading the rules came to.
enum AccessRead: Equatable, Sendable {
    case rules(AccessSheet)
    /// eido on the Mac keeps something in its rules that this app does not know.
    case appTooOld
    /// eido on the Mac is from before there were rules.
    case macTooOld

    var sheet: AccessSheet? { if case .rules(let sheet) = self { sheet } else { nil } }

    init(_ json: JSONValue) throws {
        guard let rules = json["rules"], let hash = json["hash"]?.string, let isVerified = json["verified"]?.bool,
              let isChosen = json["chosen"]?.bool, let review = json["review"]?.bool
        else { throw APIError.invalidResponse }
        let signed = json["signed"].flatMap { AccessBook($0) }
        // What was signed before has to be known too: a change is shown against it.
        guard let book = AccessBook(rules), signed != nil || json["signed"] == nil else {
            self = .appTooOld
            return
        }
        self = .rules(AccessSheet(
            book: book, hash: hash, isVerified: isVerified, isChosen: isChosen, needsReview: review,
            isForNobody: json["nobody"]?.bool == true,
            suggestions: (json["suggestions"]?.items ?? []).compactMap(Self.suggestion),
            carried: (json["carried"]?.items ?? []).compactMap(Self.carried),
            signed: signed,
            isAnythingWaiting: json["waiting"]?.items?.isEmpty == false,
            stopped: json["stopped"]?.strings ?? [], off: json["off"]?.strings ?? []))
    }

    private static func suggestion(_ json: JSONValue) -> AccessSheet.Suggestion? {
        guard let id = json["id"]?.string, let suggests = json["suggests"]?.string, let kind = json["kind"]?.string,
              let answers = json["answers"]?.whole, let line = json["line"].flatMap({ AccessLine($0) })
        else { return nil }
        return AccessSheet.Suggestion(id: id, suggests: suggests, kind: kind, answers: answers, line: line)
    }

    private static func carried(_ json: JSONValue) -> AccessSheet.Carried? {
        guard let kind = json["kind"]?.string, let act = json["act"]?.whole else { return nil }
        return AccessSheet.Carried(kind: kind, act: act)
    }
}

/// A change of the rules that is not saved yet, and all that it does.
struct AccessPlan: Equatable, Sendable {
    let book: AccessBook
    /// "Balanced to Open", when the main dial turned.
    let dial: String?
    let opens: [AccessRow]
    let closes: [AccessRow]
    /// The people, companies, kinds of sender and topics that are not as they were last signed.
    let groups: [AccessGroupChange]
    /// Rules that it takes out, by name.
    let gone: [String]
    /// The parties outside the Mac that it lets have more, by name.
    let outside: String?
    /// It ends what still runs from a setting older than the rules.
    let endsCarried: Bool
    /// Something opens, or the Mac says so, so it takes Face ID. Closing never does.
    private(set) var needsFace: Bool
    /// Something opens that no line of this says. It is not signed here.
    private(set) var isUnclear: Bool

    init(_ book: AccessBook, over sheet: AccessSheet) {
        let comparison = AccessComparison(from: sheet.book, to: book)
        let rows = AccessRows.of(comparison.changes, from: sheet.book, to: book)
        self.book = book
        opens = rows.filter(\.isWider)
        closes = rows.filter { !$0.isWider }
        gone = sheet.book.gone(in: book)
        groups = AccessGroupChange.all(in: book, over: sheet)
        // Who a group stands for is signed too, whatever it does.
        needsFace = comparison.opens || !sheet.isVerified || book.groups != sheet.book.groups
        isUnclear = comparison.opens && opens.isEmpty && groups.isEmpty
        let from = sheet.book.dialStop?.name, to = book.dialStop?.name
        dial = sheet.isVerified && from != to ? "\(from ?? "") to \(to ?? "")" : nil
        let wider = Set(rows.filter(\.isWider).map(\.pair.party))
        let names = AccessParty.all(in: book).filter { !$0.isOnMac && wider.contains($0.id) }.map(\.name)
        outside = names.isEmpty ? nil : AccessWords.list(names)
        // A signature ends it, and so does any closing about to-dos.
        let todos = AccessPair(thing: AccessArea.todos.thing, party: "claude")
        endsCarried = !sheet.carried.isEmpty
            && (needsFace || book.linesOnly || book.dial < sheet.book.dial || rows.contains { $0.pair == todos })
    }

    /// The Mac found that it opens something after all. With no line here that says what, it is
    /// signed on the Mac, where it shows.
    mutating func mustBeSigned() {
        needsFace = true
        if opens.isEmpty { isUnclear = true }
    }
}

/// Who gets what: the rules, and one change of them at a time. Closing something takes a press.
/// Opening anything is shown line by line and signed with Face ID, and the gate checks which it is.
@MainActor
@Observable
final class AccessModel {
    struct Note: Equatable {
        let text: String
        var isProblem = false
        /// It is not known whether the change was made, so the one thing to do is to look.
        var asksToLook = false
    }

    let loader: Loader<AccessRead>
    private(set) var plan: AccessPlan?
    /// How many waiting changes the plan lets go of, once the gate said so.
    private(set) var drops = 0
    /// What signing the plan switches on again. Nothing is signed before this is known.
    private(set) var switches = AccessSwitches.nothing
    private(set) var isSaving = false
    private(set) var note: Note?

    /// What the picture starts from.
    private(set) var thing: String
    /// Where it is looked at, for a thing found in more than one area.
    private(set) var area: AccessArea
    /// The party whose rule is open.
    var party: String?
    /// Counts the times a rule was picked further down, so that the page goes up to it.
    private(set) var jumps = 0

    private let session: Session
    /// The rules the plan was made over.
    private var base: String?
    /// What was sent when no clear answer came.
    private var sent: JSONValue?

    init(session: Session, thing: String? = nil, party: String? = nil) {
        self.session = session
        self.thing = thing ?? AccessArea.email.thing
        self.party = party
        area = .email
        let gate = session.gate
        loader = session.loader {
            do {
                return try AccessRead(try await gate.access())
            } catch APIError.http(404, _) {
                return .macTooOld
            }
        }
    }

    private nonisolated static let path = "/api/gate/access"

    var sheet: AccessSheet? { loader.value?.sheet }
    /// The rules on screen: with the change that is not saved, or the ones in force.
    var book: AccessBook? { plan?.book ?? sheet?.book }

    // MARK: What is on screen

    /// The thing shown. One that these rules do not have falls back to its area.
    func shownThing(in book: AccessBook) -> String { book.parts(thing) == nil ? area.thing : thing }

    func show(_ thing: String, in area: AccessArea? = nil, party: String? = nil) {
        self.thing = thing
        if let area { self.area = area }
        self.party = party
    }

    /// Shows a rule picked from a list below the picture.
    func jump(to pair: AccessPair, in area: AccessArea?) {
        show(pair.thing, in: area, party: pair.party)
        jumps += 1
    }

    func look(in area: AccessArea) { self.area = area }

    // MARK: Changing

    /// The rules as the owner would have them. The same as those in force is no change.
    func edit(_ book: AccessBook) {
        guard let sheet, !isSaving else { return }
        note = nil
        drops = 0
        base = sheet.hash
        plan = book == sheet.book ? nil : AccessPlan(book, over: sheet)
        switches = switchesToAsk(over: sheet)
    }

    /// Only an owner who had switched something off and has signed no rules yet has anything to be told.
    private func switchesToAsk(over sheet: AccessSheet) -> AccessSwitches {
        guard plan?.needsFace == true else { return .nothing }
        if !sheet.isVerified { return .unnamed }
        return sheet.off.isEmpty ? .nothing : .asking
    }

    /// All that the gate has to say of the plan before the press.
    func ask() async {
        await countDrops()
        await askSwitches()
    }

    /// Which tools the owner had switched off come back when exactly these rules are signed. Nothing is
    /// changed.
    func askSwitches() async {
        guard let plan, let sheet, base == sheet.hash, switches == .asking || switches == .failed else { return }
        struct Answer: Decodable, Sendable { let tools: [String] }
        switches = .asking
        do {
            let answer: Answer = try await session.gate.api.post(
                "\(Self.path)/prepare/tools", body: Self.value(plan.book, over: sheet))
            if self.plan == plan { switches = .known(answer.tools.map(AccessLeftovers.tool)) }
        } catch {
            guard self.plan == plan else { return }
            switches = .failed
            await session.check(after: ControlProblem(error))
        }
    }

    func discard() {
        plan = nil
        note = nil
    }

    /// The rules were read again. A change made over other ones is put aside, never carried over.
    func settle() {
        guard plan != nil, !isSaving, let sheet, base != sheet.hash else { return }
        plan = nil
        note = Note(text: "The rules changed somewhere else, so your change was put aside.", isProblem: true)
    }

    /// What closing would let go of, asked before the press. Nothing is changed.
    func countDrops() async {
        guard let plan, !plan.needsFace, let sheet, sheet.isAnythingWaiting, base == sheet.hash else { return }
        struct Answer: Decodable, Sendable {
            struct Count: Decodable, Sendable { let count: Int }
            let drops: [Count]
        }
        let answer: Answer? = try? await session.gate.api.post(
            "\(Self.path)/close/drops", body: Self.value(plan.book, over: sheet))
        guard let answer, self.plan == plan else { return }
        drops = answer.drops.reduce(0) { $0 + $1.count }
    }

    /// Puts the plan in force. True once the Mac said so.
    @discardableResult
    func save() async -> Bool {
        guard let plan, let sheet, !isSaving, base == sheet.hash, !plan.isUnclear, switches.isKnown else { return false }
        let value = Self.value(plan.book, over: sheet)
        isSaving = true
        note = nil
        sent = nil
        defer { isSaving = false }
        do {
            let now = plan.needsFace ? try await sign(value) : try await close(value)
            done(now, wasSigned: plan.needsFace)
            return true
        } catch {
            return await failed(ControlProblem(error, sent: true), value)
        }
    }

    private static func value(_ book: AccessBook, over sheet: AccessSheet) -> JSONValue {
        ["rules": book.json, "replaces": .string(sheet.hash)]
    }

    private func close(_ value: JSONValue) async throws -> AccessRead {
        let answer: JSONValue = try await session.gate.api.post("\(Self.path)/close", body: value)
        return try AccessRead(answer)
    }

    private func sign(_ value: JSONValue) async throws -> AccessRead {
        struct Body: Encodable, Sendable {
            let value: JSONValue
            let authorization: ControlSignature
        }
        let control = ControlApproval(session)
        let checked = try await prepare(value)
        let answer: JSONValue = try await control.submit(
            checked, to: "\(Self.path)/complete", reason: "Change who gets what",
            body: { Body(value: value, authorization: $0) })
        return try AccessRead(answer)
    }

    /// The gate sends the rules back as they are, and not as the text it hashed. This iPhone writes that
    /// text itself, from what it asked for, so the hash and the challenge can only be over the plan.
    private func prepare(_ value: JSONValue) async throws -> CheckedControl {
        struct Prepared: Decodable, Sendable {
            let id: String
            let purpose: String
            let target: String
            let payloadHash: String
            let nonce: String
            let challenge: String
            let value: JSONValue
        }
        do {
            let answer: Prepared = try await session.gate.api.post("\(Self.path)/prepare", body: value, timeout: 30)
            guard answer.value == value else { throw ControlProblem.different }
            return try CheckedControl(
                PreparedControl(
                    id: answer.id, purpose: answer.purpose, target: answer.target, payload: CanonicalJSON.text(value),
                    payloadHash: answer.payloadHash, nonce: answer.nonce, challenge: answer.challenge),
                expected: ExpectedControl(target: "access-rules", payload: value))
        } catch {
            // Preparing changes nothing, so no answer to it means that nothing happened.
            throw ControlProblem(error)
        }
    }

    private func done(_ now: AccessRead, wasSigned: Bool) {
        loader.set(now)
        plan = nil
        note = Note(text: wasSigned ? "Done. These rules are in force now." : "Closed. Opening it again takes \(Biometry.here.name).")
        session.changed()
    }

    private func failed(_ problem: ControlProblem, _ value: JSONValue) async -> Bool {
        switch problem {
        case .unconfirmed:
            sent = value
            return await lookUp()
        case .refused("opens_access"):
            plan?.mustBeSigned()
            if let sheet { switches = switchesToAsk(over: sheet) }
            let next = plan?.isUnclear == true ? "" : ", so it needs \(Biometry.here.name)"
            note = Note(text: "This opens something after all\(next). Nothing was changed.", isProblem: true)
        case .refused("stale"):
            plan = nil
            await loader.refresh()
            note = Note(text: "The rules changed somewhere else. Nothing was changed here. Look again.", isProblem: true)
        case .refused("already_decided"), .signatureRefused:
            note = Note(text: ControlProblem.signatureRefused.message, isProblem: true)
        default:
            note = Note(text: problem.message, isProblem: problem != .cancelled)
            await session.check(after: problem)
        }
        return false
    }

    /// Asks again what became of a change that got no clear answer.
    func lookAgain() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        _ = await lookUp()
    }

    /// No clear answer came to a change that was sent: the rules in force say what became of it.
    private func lookUp() async -> Bool {
        guard let sent, let before = sent["replaces"]?.string else { return false }
        await loader.refresh()
        guard loader.problem == nil, let sheet else {
            note = Note(
                text: "No answer from your Mac. This may or may not be in force.", isProblem: true, asksToLook: true)
            return false
        }
        self.sent = nil
        if sheet.hash == before {
            note = Note(text: "No answer came back. Nothing was changed. Try again.", isProblem: true)
            return false
        }
        plan = nil
        var asked = sent["rules"].flatMap { AccessBook($0) }
        // The gate marks what a closing ended.
        if sheet.book.linesOnly { asked?.linesOnly = true }
        guard asked == sheet.book else {
            note = Note(text: "The rules changed somewhere else. Look again.", isProblem: true)
            return false
        }
        note = Note(text: "Done. These rules are in force now.")
        session.changed()
        return true
    }

    // MARK: What eido suggests

    /// Puts a suggestion in the plan. It changes nothing by itself.
    func take(_ suggestion: AccessSheet.Suggestion) {
        guard let sheet, let parts = sheet.book.parts(suggestion.line.thing) else { return }
        jump(to: suggestion.line.pair, in: parts.areas.first)
        edit(sheet.book.with(suggestion.line))
    }

    func decline(_ suggestion: AccessSheet.Suggestion) async {
        do {
            let answer: JSONValue = try await session.gate.api.post(
                "\(Self.path)/suggestions/decline", body: ["id": suggestion.id])
            loader.set(try AccessRead(answer))
        } catch {
            note = Note(text: "That was not saved. Try again.", isProblem: true)
        }
    }
}
