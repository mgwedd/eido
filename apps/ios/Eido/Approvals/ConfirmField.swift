import Foundation
import Observation

/// One thing eido read in a document and is not sure of, for the owner to confirm or correct. It
/// comes only from a checked `confirm.field` proposal: confirming writes to eido's own record on the
/// Mac and sends nothing to anyone.
struct ConfirmField: Equatable, Sendable {
    let intentId: String
    let extractionId: String
    /// `action`, `party`, `reference_number`, `amount` or `due_date`.
    let name: String
    /// The words in the document.
    let raw: String
    /// What eido made of them: text, a number, or an amount in minor units with its currency.
    let typed: JSONValue?
    /// Both as the proposal has them. They go back to core, which confirms them only while it holds
    /// the same.
    let shown: JSONValue
    let documentId: String
    let documentTitle: String?
    let page: Int?
    let line: Int?
    /// Both in percent.
    let confidence: Int
    let threshold: Int
    let contextSources: [String]

    init?(_ approval: CheckedApproval) {
        guard approval.kind == "confirm.field" else { return nil }
        let args = approval.args
        guard let extractionId = args["extractionId"]?.string, let name = args["field"]?.string,
              let shown = args["value"], let raw = shown["raw"]?.string, let documentId = args["source"]?["docSha256"]?.string,
              let confidence = args["confidence"]?.number, let threshold = args["threshold"]?.number
        else { return nil }
        intentId = approval.intentId
        self.extractionId = extractionId
        self.name = name
        self.raw = raw
        self.shown = shown
        let typed = shown["typed"]
        self.typed = typed == JSONValue.null ? nil : typed
        self.documentId = documentId
        documentTitle = args["documentTitle"]?.string
        page = args["source"]?["page"]?.number.flatMap { Int(exactly: $0) }
        line = args["source"]?["line"]?.number.flatMap { Int(exactly: $0) }
        self.confidence = Self.percent(confidence)
        self.threshold = Self.percent(threshold)
        contextSources = args["contextSources"]?.strings ?? []
    }

    private static func percent(_ share: Double) -> Int { Int((min(max(share, 0), 1) * 100).rounded()) }

    var label: String {
        switch name {
        case "action": "Action"
        case "party": "Party"
        case "amount": "Amount"
        case "due_date": "Due date"
        case "reference_number": "Reference number"
        default: name.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    /// eido found the words but could not turn them into an amount or a date.
    var isNotUnderstood: Bool { typed == nil && (name == "amount" || name == "due_date") }

    /// The due date as a day, when eido made one of it.
    var day: String? {
        guard name == "due_date", let day = typed?.string, EditTime.isDay(day) else { return nil }
        return day
    }

    /// The value to confirm, as people write it.
    func value(locale: Locale = .current) -> String {
        if let day { return Self.written(day: day, locale: locale) }
        guard let typed else { return raw }
        if let text = typed.string { return text }
        if let number = typed.number { return number.formatted(.number.locale(locale)) }
        guard let minor = typed["amount_minor"]?.number, let currency = typed["currency"]?.string else { return raw }
        return Self.written(minor: minor, currency: currency, locale: locale)
    }

    static func written(day: String, locale: Locale) -> String {
        // Read and written on one clock, so the day can't move.
        guard let date = EditTime.date(day: day, in: .gmt) else { return day }
        return date.formatted(Date.FormatStyle(
            date: .long, time: .omitted, locale: locale, calendar: EditTime.calendar(.gmt), timeZone: .gmt))
    }

    private static func written(minor: Double, currency: String, locale: Locale) -> String {
        (Decimal(minor) / 100).formatted(.currency(code: currency).precision(.fractionLength(2)).locale(locale))
    }

    /// What a correction starts from. Core reads amounts only as US dollars, written the US way.
    var correction: String {
        guard name == "amount" else { return value() }
        return value(locale: Locale(identifier: "en_US"))
    }

    /// Where the words stand: "Page 1, line 12".
    var place: String {
        let parts = [page.map { "page \($0)" }, line.map { "line \($0)" }].compactMap { $0 }.joined(separator: ", ")
        return parts.prefix(1).uppercased() + parts.dropFirst()
    }
}

/// Why confirming did not finish.
struct ConfirmFieldProblem: Equatable, Sendable {
    let message: String
    /// There is nothing left to confirm, so the card can only be cleared.
    var canClear = false
    /// The card is no longer the one on screen, so it has to be read again.
    var asksToRead = false
}

/// Confirms or corrects one field: core writes the value first, then the gate closes the card. In
/// the other order a value that could not be saved would leave no card to try again from. The gate is
/// asked before both whether the card is still the one on screen.
@MainActor
@Observable
final class ConfirmFieldModel {
    let field: ConfirmField
    var isCorrecting: Bool
    /// The corrected text, or for a due date the picked day.
    var text: String
    var date: Date
    private(set) var isWorking = false
    private(set) var problem: ConfirmFieldProblem?

    /// Core has the value, so only closing the card is left.
    private(set) var isSaved = false
    /// A correction left the phone, so core may hold it in place of what was read.
    private var sentCorrection = false
    private let session: Session
    private let approval: CheckedApproval

    enum Answer: Equatable, Sendable {
        case asRead
        case corrected(String)
    }

    init(session: Session, approval: CheckedApproval, field: ConfirmField, now: Date = Date()) {
        self.session = session
        self.approval = approval
        self.field = field
        isCorrecting = field.isNotUnderstood
        text = field.correction
        let day = field.day ?? EditTime.day(now, in: .current)
        date = EditTime.date(day: day, in: .gmt) ?? now
    }

    /// The clock the date picker shows. A due date has no zone, so it stays on one.
    static let zone = TimeZone.gmt

    var isDate: Bool { field.name == "due_date" }

    var answer: Answer {
        guard isCorrecting else { return .asRead }
        if isDate {
            let day = EditTime.day(date, in: Self.zone)
            return day == field.day ? .asRead : .corrected(day)
        }
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return typed == field.correction && !field.isNotUnderstood ? .asRead : .corrected(typed)
    }

    var canConfirm: Bool {
        guard !isWorking else { return false }
        guard !isSaved else { return true }
        guard case .corrected(let value) = answer else { return true }
        return !value.isEmpty && value.utf16.count <= 300
    }

    /// The button says what it saves.
    func confirmTitle(locale: Locale = .current) -> String {
        guard !isSaved else { return "Close this card" }
        guard isCorrecting else { return field.isNotUnderstood ? "Keep it as written" : "That's right" }
        return isDate ? "Save \(ConfirmField.written(day: EditTime.day(date, in: Self.zone), locale: locale))" : "Save this"
    }

    /// True when the card is done with.
    func confirm() async -> Bool {
        guard canConfirm else { return false }
        isWorking = true
        problem = nil
        defer { isWorking = false }
        let held: CheckedApproval
        do {
            held = try await stillShown()
        } catch {
            let why = ApprovalModel.problem(error)
            // The value is saved, and someone else closed the card.
            if isSaved, Self.isClosed(why) {
                session.changed()
                return true
            }
            problem = notHeld(why)
            await checkSession(error)
            return false
        }
        do {
            if !isSaved { try await saveValue() }
        } catch {
            problem = notSaved(error)
            await checkSession(error)
            return false
        }
        do {
            // A tap that names the hash of what is shown, or a signature where its document was flagged.
            _ = try await session.approver.approve(held, reason: "Confirm the \(field.label.lowercased())")
        } catch where Self.isClosed(error) {
            // The value is saved, and the card is closed.
        } catch {
            problem = ConfirmFieldProblem(message: Self.stillOpen)
            await checkSession(error)
            return false
        }
        session.changed()
        return true
    }

    private static let stillOpen = "The value is saved, but this card may still be open. Try again to close it."

    /// The card as the gate holds it now, which has to be the one on screen.
    private func stillShown() async throws -> CheckedApproval {
        let held = try await session.approver.prepare(field.intentId)
        guard held.payloadHash == approval.payloadHash else { throw ApprovalProblem.changed }
        return held
    }

    /// Why nothing was sent: the card could not be read again, or is another one by now.
    private func notHeld(_ why: ApprovalProblem) -> ConfirmFieldProblem {
        switch why {
        case .changed, .unreadable:
            ConfirmFieldProblem(
                message: isSaved
                    ? "The value is saved, but this card changed since you opened it. Read it again."
                    : "This changed since you opened it. Nothing was saved.",
                asksToRead: true)
        case _ where isSaved: ConfirmFieldProblem(message: Self.stillOpen)
        case .alreadyDecided, .notFound, .lapsed:
            ConfirmFieldProblem(message: "This is no longer waiting. Nothing was saved.", canClear: true)
        case .offline: ConfirmFieldProblem(message: "Can't reach your Mac. Nothing was saved.")
        default: ConfirmFieldProblem(message: "eido turned this down. Nothing was saved.")
        }
    }

    /// Turns down a card whose reading is gone, so it stops waiting. True when it is.
    func clear() async -> Bool {
        guard !isWorking else { return false }
        isWorking = true
        defer { isWorking = false }
        do {
            try await session.approver.reject(field.intentId, reason: .notNeeded)
        } catch where Self.isClosed(error) {
            // It is gone already.
        } catch {
            problem = ConfirmFieldProblem(message: "This card could not be cleared. Try again.", canClear: true)
            await checkSession(error)
            return false
        }
        session.changed()
        return true
    }

    private func saveValue() async throws {
        switch answer {
        case .corrected(let value):
            sentCorrection = true
            try await session.core.confirm(field, value: value)
        case .asRead:
            try await session.core.confirm(field, value: sentCorrection ? field.day ?? field.correction : nil)
        }
        isSaved = true
    }

    /// Someone decided it in the meantime.
    private static func isClosed(_ error: any Error) -> Bool {
        switch error {
        case APIError.http(_, let code): ["already_decided", "not_found", "lapsed"].contains(code)
        case let problem as ApprovalProblem: [.alreadyDecided, .notFound, .lapsed].contains(problem)
        default: false
        }
    }

    private func notSaved(_ error: any Error) -> ConfirmFieldProblem {
        switch error {
        case APIError.http(_, "invalid"):
            ConfirmFieldProblem(message: field.name == "amount"
                ? "eido could not read that amount. Write US dollars, such as $1,250.00."
                : "eido could not read that. Write it another way.")
        case APIError.http(_, "not_found"):
            ConfirmFieldProblem(message: "eido no longer has this reading, so there is nothing to confirm.", canClear: true)
        case APIError.http(_, "value_changed"):
            ConfirmFieldProblem(
                message: "eido has another value here by now, so nothing was confirmed. Correct it, or clear this card.",
                canClear: true)
        case _ where !APIError.isUnclear(error):
            ConfirmFieldProblem(message: "eido turned this down. Nothing was saved.")
        default:
            // Saving the same value twice changes nothing.
            ConfirmFieldProblem(message: "No answer from your Mac, so this may or may not be saved. You can safely try again.")
        }
    }

    private func checkSession(_ error: any Error) async {
        switch error {
        case APIError.http(401, _), ApprovalProblem.refused: _ = await session.refused()
        default: break
        }
    }
}

extension CoreClient {
    /// Records the owner's word on one field: their own value, or that what the card showed is right.
    func confirm(_ field: ConfirmField, value: String?) async throws {
        struct Body: Encodable {
            let field: String
            let value: String?
            let shown: JSONValue?
        }
        struct Saved: Decodable { let ok: Bool }
        let saved: Saved = try await api.post(
            "/api/core/extractions/\(Self.encode(field.extractionId))/confirm",
            body: Body(field: field.name, value: value, shown: value == nil ? field.shown : nil))
        guard saved.ok else { throw APIError.invalidResponse }
    }
}
