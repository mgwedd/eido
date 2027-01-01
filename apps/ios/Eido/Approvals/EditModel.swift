import Foundation
import Observation

/// Why a change was not saved, and what the form does next.
struct EditRefusal: Equatable, Sendable {
    let message: String
    /// No change to this proposal can be saved from here any more.
    var isLocked = false
    var canRetry = false
    /// The proposal is no longer the one on screen, so what waits has to be read again.
    var isSettled = false

    /// `afterNoAnswer`: an earlier try got no answer, so that one may have been saved.
    init(_ error: any Error, afterNoAnswer: Bool = false) {
        switch error {
        case APIError.http(let status, _) where status >= 500: self = .noAnswer
        case APIError.http(_, let code):
            switch code {
            case "tier_changed":
                message = ApprovalProblem.tierChanged.message
            case "invalid_request":
                message = "eido could not accept these changes. Check each one and save again."
            case "forbidden":
                message = "eido does not allow changes to this one."
                isLocked = true
            case "already_decided", "not_found", "lapsed":
                message = afterNoAnswer
                    ? "Your change may already be saved. Look in Waiting for you."
                    : ApprovalProblem(error).message
                isLocked = true
                isSettled = true
            default:
                message = "eido turned this down. Nothing was changed."
            }
        case is ApprovalProblem:
            // The gate kept the change, but what it sent back can't be checked on this iPhone.
            message = "This was saved, but it can't be shown here safely. Look in Waiting for you."
            isLocked = true
            isSettled = true
        default:
            self = .noAnswer
        }
    }

    private init(message: String, canRetry: Bool) {
        self.message = message
        self.canRetry = canRetry
    }

    /// Offline, a timeout, or an answer that can't be read: nobody knows whether it was saved.
    static let noAnswer = EditRefusal(
        message: "No answer from your Mac, so this may or may not be saved. Your changes are still here.", canRetry: true)
}

/// One open edit form: what the owner changed so far, and saving it. Nothing is approved here.
@MainActor
@Observable
final class EditModel {
    /// One address or checklist item, with an identity of its own while it is typed.
    struct Row: Identifiable, Equatable, Sendable {
        let id: Int
        var text: String
    }

    let approval: CheckedApproval
    let fields: [EditField]
    let zone: TimeZone
    /// What each picker lists, by the field's key.
    let choices: [String: Loader<EditChoices>]

    private(set) var values: [String: EditValue] = [:]
    private(set) var rows: [String: [Row]] = [:]
    /// The tag being typed. It counts as added when the form is saved.
    var tagDraft = ""
    private(set) var isSaving = false
    private(set) var refusal: EditRefusal?
    /// The saved proposal, when the gate kept something else than what was typed.
    private(set) var savedDifferently: CheckedApproval?

    private let session: Session
    private var nextRow = 0
    private var gotNoAnswer = false

    init(session: Session, approval: CheckedApproval, zone: TimeZone = .current) {
        let form = EditForm.fields(of: approval.payload, in: zone)
        let api = session.gate.api
        var choices: [String: Loader<EditChoices>] = [:]
        for field in form {
            guard case .choice(let source) = field.kind else { continue }
            choices[field.key] = session.loader { try await EditChoices.load(source, from: api) }
        }
        self.session = session
        self.approval = approval
        self.zone = zone
        self.choices = choices
        fields = form
        for field in form where field.kind == .addresses || field.kind == .checklist {
            rows[field.key] = field.initial.list.map { newRow($0) }
        }
    }

    // MARK: Values

    func value(_ field: EditField) -> EditValue { values[field.key] ?? field.initial }

    func isChanged(_ field: EditField) -> Bool { value(field) != field.initial }

    var isAllDay: Bool { EditForm.isAllDay(fields, values: values, payload: approval.payload) }

    var hasEdits: Bool { fields.contains { isChanged($0) } || !newTags.isEmpty }

    var isLocked: Bool { refusal?.isLocked == true || savedDifferently != nil }

    var canSave: Bool { hasEdits && !isSaving && !isLocked && fields.allSatisfy { problem($0) == nil } }

    func problem(_ field: EditField) -> String? {
        EditCheck.problem(with: field, among: fields, values: values, allDay: isAllDay, in: zone)
    }

    func label(_ field: EditField) -> String {
        guard isAllDay, let bound = field.bound else { return field.label }
        return bound == .firstDay ? "First day" : "Last day"
    }

    func set(_ field: EditField, to value: EditValue) {
        if field.key == EditForms.allDayKey {
            values = EditForm.switching(allDay: value.flag, fields, values: values)
        } else {
            values[field.key] = value
        }
    }

    /// Text that stays on one line however long it is, such as a subject.
    func setLine(_ field: EditField, _ text: String) { set(field, to: .text(Self.oneLine(text))) }

    // MARK: Dates

    /// The date a picker shows for a time or a day.
    func date(_ field: EditField) -> Date {
        let text = value(field).text
        let shown = isAllDay && field.bound != nil
            ? EditTime.date(day: EditForm.shownDay(field, text), in: zone)
            : EditTime.date(local: text, in: zone) ?? EditTime.date(day: text, in: zone)
        return shown ?? Date()
    }

    func setDate(_ field: EditField, _ date: Date) {
        let day = EditTime.day(date, in: zone)
        if isAllDay, field.bound != nil {
            set(field, to: .text(EditForm.picking(day, for: field, in: value(field).text)))
        } else {
            set(field, to: .text(field.kind == .time ? EditTime.local(date, in: zone) : day))
        }
    }

    /// Gives an empty field a value to change: the next full hour, or today.
    func startDate(_ field: EditField, now: Date = Date()) {
        let calendar = EditTime.calendar(zone)
        let hour = calendar.dateInterval(of: .hour, for: now)?.end ?? now
        setDate(field, field.kind == .time ? hour : now)
    }

    /// A schedule's picker shows any day as this one choice, with a date picker below it.
    static let someDay = "day"

    func whenOptions(_ field: EditField) -> [EditChoices.Option] {
        var words = [("today", "Today"), ("someday", "Someday")]
        if field.offersEvening { words.insert(("evening", "This evening"), at: 1) }
        if field.isOptional { words.insert(("", field.blank), at: 0) }
        // What it has now stays a choice even when the form offers it nowhere else.
        let current = field.initial.text
        if !EditTime.isDay(current), !words.contains(where: { $0.0 == current }) {
            words.append((current, current.prefix(1).uppercased() + current.dropFirst()))
        }
        words.append((Self.someDay, "Pick a date"))
        return words.map { EditChoices.Option(value: $0.0, label: $0.1) }
    }

    func when(_ field: EditField) -> String {
        let text = value(field).text
        return EditTime.isDay(text) ? Self.someDay : text
    }

    func setWhen(_ field: EditField, _ choice: String) {
        if choice != Self.someDay {
            set(field, to: .text(choice))
        } else if EditTime.isDay(field.initial.text) {
            set(field, to: field.initial)
        } else if when(field) != Self.someDay {
            startDate(field)
        }
    }

    // MARK: Lists

    func row(_ field: EditField, _ id: Int) -> String { rows[field.key]?.first { $0.id == id }?.text ?? "" }

    /// Changes one row. A return typed in it opens the next one, whose id comes back.
    @discardableResult
    func setRow(_ field: EditField, _ id: Int, _ text: String) -> Int? {
        guard let index = rows[field.key]?.firstIndex(where: { $0.id == id }) else { return nil }
        rows[field.key]?[index].text = Self.oneLine(text)
        readRows(field)
        guard text.hasSuffix("\n"), !Self.oneLine(text).isEmpty else { return nil }
        let next = newRow("")
        rows[field.key]?.insert(next, at: index + 1)
        return next.id
    }

    func addRow(_ field: EditField) -> Int {
        let row = newRow("")
        rows[field.key, default: []].append(row)
        return row.id
    }

    func removeRow(_ field: EditField, _ id: Int) {
        rows[field.key]?.removeAll { $0.id == id }
        readRows(field)
    }

    private func newRow(_ text: String) -> Row {
        nextRow += 1
        return Row(id: nextRow, text: text)
    }

    /// Empty rows are not sent. Several addresses pasted into one row count as several.
    private func readRows(_ field: EditField) {
        let texts = (rows[field.key] ?? []).flatMap { row -> [String] in
            let parts = Self.parts(row.text)
            return field.kind == .addresses && parts.count > 1 && parts.allSatisfy({ $0.contains("@") }) ? parts : [row.text]
        }
        set(field, to: .list(texts.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }))
    }

    private var tagField: EditField? { fields.first { $0.kind == .tags } }

    /// The typed tags that are not there yet.
    var newTags: [String] {
        guard let tagField else { return [] }
        let known = value(tagField).list
        return Self.parts(tagDraft).reduce(into: [String]()) { new, tag in
            if !known.contains(tag), !new.contains(tag) { new.append(tag) }
        }
    }

    func addTags() {
        guard let tagField else { return }
        let new = newTags
        tagDraft = ""
        if !new.isEmpty { set(tagField, to: .list(value(tagField).list + new)) }
    }

    func removeTag(_ field: EditField, _ tag: String) {
        set(field, to: .list(value(field).list.filter { $0 != tag }))
    }

    private static func parts(_ text: String) -> [String] {
        text.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    private static func oneLine(_ text: String) -> String {
        var text = text
        while text.last?.isNewline == true { text.removeLast() }
        return text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: " ")
    }

    // MARK: Saving

    /// Sends the changed proposal. The gate stores it as a new one in place of this one and sends
    /// that back, for the owner to read in full. Nil when it was not saved, or was kept differently.
    func save() async -> CheckedApproval? {
        addTags()
        guard canSave else { return nil }
        isSaving = true
        refusal = nil
        defer { isSaving = false }
        let intent = EditForm.edited(approval.payload, values: values, in: zone)
        do {
            let saved = try await session.approver.edit(approval.intentId, to: intent)
            guard EditForm.holds(saved.payload, changesOf: intent, to: approval.payload) else {
                savedDifferently = saved
                session.changed()
                return nil
            }
            return saved
        } catch {
            let found = EditRefusal(error, afterNoAnswer: gotNoAnswer)
            refusal = found
            if found.canRetry { gotNoAnswer = true }
            if found.isSettled { session.changed() }
            if case APIError.http(401, _) = error { _ = await session.refused() }
            return nil
        }
    }
}
