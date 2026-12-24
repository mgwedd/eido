import Foundation

/// What the gate would refuse in the form, said beside the field before anything is sent. Only what
/// the owner changed is checked: the rest is as it was proposed.
enum EditCheck {
    /// What is wrong with a field's new value, or nil.
    static func problem(
        with field: EditField, among fields: [EditField], values: [String: EditValue], allDay: Bool, in zone: TimeZone
    ) -> String? {
        if field.key == "end", field.bound != nil {
            return order(of: field, among: fields, values: values, allDay: allDay, in: zone)
        }
        guard let value = values[field.key], value != field.initial else { return nil }
        switch field.kind {
        case .addresses:
            if value.list.isEmpty { return field.key == "to" ? "Add at least one address." : nil }
            if value.list.count > 50 { return "That is more than 50 addresses." }
            let bad = value.list.first { !field.initial.list.contains($0) && !isAddress($0, limit: field.limit ?? 320) }
            return bad.map { "\u{201C}\($0)\u{201D} is not a full email address." }
        case .tags, .checklist:
            let most = field.kind == .tags ? 50 : 100
            if value.list.count > most { return "That is more than \(most)." }
            return value.list.contains { isLong($0, field.limit) } ? tooLong(field) : nil
        case .text, .block, .fileName:
            return text(value.text, in: field)
        case .time, .day, .when, .flag, .choice, .domain:
            return nil
        }
    }

    private static func text(_ text: String, in field: EditField) -> String? {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !field.isOptional, !field.mayBeBlank {
            return "This can't be empty."
        }
        if isLong(text, field.limit) { return tooLong(field) }
        guard field.isFileName else { return nil }
        if text.contains("/") { return "A file name can't hold a slash." }
        return text == "." || text == ".." ? "This is not a file name." : nil
    }

    private static func order(
        of end: EditField, among fields: [EditField], values: [String: EditValue], allDay: Bool, in zone: TimeZone
    ) -> String? {
        guard let start = fields.first(where: { $0.key == "start" }) else { return nil }
        let changed = [start.key, end.key, EditForms.allDayKey].contains { key in
            fields.contains { $0.key == key && (values[key] ?? $0.initial) != $0.initial }
        }
        let from = (values[start.key] ?? start.initial).text
        let to = (values[end.key] ?? end.initial).text
        guard changed else { return nil }
        if allDay {
            return EditForm.shownDay(end, to) < EditForm.shownDay(start, from) ? "The last day is before the first." : nil
        }
        guard let starts = EditTime.date(local: from, in: zone), let ends = EditTime.date(local: to, in: zone) else { return nil }
        return ends > starts ? nil : "The end has to be after the start."
    }

    private static func isAddress(_ text: String, limit: Int) -> Bool {
        let parts = EditAccount.split(text)
        return parts.name.count > 1 && !parts.domain.isEmpty && !text.contains(where: \.isNewline) && !isLong(text, limit)
    }

    /// The gate counts UTF-16 units.
    private static func isLong(_ text: String, _ limit: Int?) -> Bool { limit.map { text.utf16.count > $0 } ?? false }

    private static func tooLong(_ field: EditField) -> String { "This is too long. The most is \(field.limit ?? 0) characters." }
}
