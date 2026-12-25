import Foundation

/// Which parts of a proposal the owner can change, and the whole changed proposal their answers
/// make. It follows the web app's edit form (`apps/web/lib/queue/edit.ts`): a field left alone keeps
/// its exact value, and what the form does not show is kept as it was. The one difference is an
/// all-day event, whose dates are never moved to another clock, an invitation's included.
enum EditForm {
    /// True when the kind has a form, the payload holds something the form can change, and its boxes can
    /// hold what they start with.
    static func canEdit(_ approval: CheckedApproval) -> Bool {
        let shown = fields(of: approval.payload, in: .current)
        return !shown.isEmpty && shown.allSatisfy { field in
            ApprovalText.fitsBox(field.initial.text) && field.initial.list.allSatisfy(ApprovalText.fitsBox)
        }
    }

    /// The kind's fields that the payload carries, and its optional ones even when it does not.
    /// `zone` is the clock its times are shown on.
    static func fields(of payload: JSONValue, in zone: TimeZone) -> [EditField] {
        guard let kind = payload["kind"]?.string, let args = payload["args"], args.members != nil,
              let form = EditForms.all[kind]
        else { return [] }
        var fields: [EditField] = []
        for var field in form {
            // Right after the recipients they are about.
            if field.key == "subject" { fields += domainFields(payload) }
            if field.kind == .choice(.mailAccounts) {
                guard let account = EditAccount(connector: payload["connector"], address: payload["from"])
                else { continue }
                field.initial = .text(account.value)
            } else {
                guard let shown = value(of: field, args: args, in: zone) else { continue }
                field.initial = shown
            }
            if case .choice(.folders) = field.kind {
                // The folders listed are those of the file's own approved root.
                guard let root = args["root"]?.string, !root.isEmpty else { continue }
                field.kind = .choice(.folders(root: root))
            }
            fields.append(field)
        }
        return fields
    }

    /// The payload with the changed values in place. `values` holds the fields the owner touched.
    static func edited(_ payload: JSONValue, values: [String: EditValue], in zone: TimeZone) -> JSONValue {
        guard var whole = payload.members, let before = payload["args"], var args = before.members else { return payload }
        let form = fields(of: payload, in: zone)
        let allDay = isAllDay(form, values: values, payload: payload)
        let turned = allDay != (before[EditForms.allDayKey]?.bool == true)
        for field in form {
            let value = values[field.key] ?? field.initial
            // Switching All day rewrites both ends too, so they stay a valid pair.
            guard value != field.initial || (field.bound != nil && turned) else { continue }
            switch field.kind {
            case .domain:
                continue
            case .choice(.mailAccounts):
                let account = EditAccount(value: value.text)
                whole["connector"] = .string(account.connector)
                whole["from"] = .string(account.address)
            default:
                args[field.key] = written(value, as: field, was: before[field.key], allDay: allDay, in: zone)
            }
        }
        let counted: [JSONValue] = domainEntries(of: payload, stillIn: args).map { answered($0, by: values) }
        if counted.isEmpty {
            whole.removeValue(forKey: "recipientDomains")
        } else {
            whole["recipientDomains"] = .array(counted)
        }
        whole["args"] = .object(args)
        return .object(whole)
    }

    /// True when every change in `sent` is in what the gate stored. The gate leaves out an empty
    /// list, which says the same.
    static func holds(_ stored: JSONValue, changesOf sent: JSONValue, to original: JSONValue) -> Bool {
        hold(stored.members, sent.members, original.members)
            && hold(stored["args"]?.members, sent["args"]?.members, original["args"]?.members)
    }

    private static func hold(
        _ stored: [String: JSONValue]?, _ sent: [String: JSONValue]?, _ original: [String: JSONValue]?
    ) -> Bool {
        guard let stored, let sent, let original else { return false }
        return Set(sent.keys).union(original.keys).allSatisfy { key in
            key == "args" || sent[key] == original[key] || filled(stored[key]) == filled(sent[key])
        }
    }

    private static func filled(_ value: JSONValue?) -> JSONValue? {
        value?.items?.isEmpty == true ? nil : value
    }

    // MARK: All day

    /// All day as the form has it. An invitation has no switch, so its payload says.
    static func isAllDay(_ fields: [EditField], values: [String: EditValue], payload: JSONValue) -> Bool {
        guard let field = fields.first(where: { $0.key == EditForms.allDayKey }) else {
            return payload["args"]?[EditForms.allDayKey]?.bool == true
        }
        return (values[field.key] ?? field.initial).flag
    }

    /// The values after All day is switched. An end date that names the day after the last one moves
    /// with the switch, so the days on screen stay the same and switching back gives the same times.
    static func switching(allDay: Bool, _ fields: [EditField], values: [String: EditValue]) -> [String: EditValue] {
        var values = values
        values[EditForms.allDayKey] = .flag(allDay)
        for field in fields where field.bound == .dayAfterLast {
            let end = (values[field.key] ?? field.initial).text
            // An end at midnight already is the day after the last one.
            guard end.count == 16, !end.hasSuffix("T00:00") else { continue }
            let day = EditTime.day(String(end.prefix(10)), adding: allDay ? 1 : -1)
            values[field.key] = .text("\(day)\(end.dropFirst(10))")
        }
        return values
    }

    /// The day an all-day event's start or end shows as: its first or last day.
    static func shownDay(_ field: EditField, _ text: String) -> String {
        EditTime.day(String(text.prefix(10)), adding: field.bound == .dayAfterLast ? -1 : 0)
    }

    /// `text` with the first or last day the owner picked. The time stays, for when All day goes off.
    static func picking(_ day: String, for field: EditField, in text: String) -> String {
        let written = EditTime.day(day, adding: field.bound == .dayAfterLast ? 1 : 0)
        return "\(written)\(text.dropFirst(10))"
    }

    // MARK: Reading

    private static func value(of field: EditField, args: JSONValue, in zone: TimeZone) -> EditValue? {
        guard let value = args[field.key] else {
            guard field.isOptional else { return nil }
            switch field.kind {
            case .addresses, .tags, .checklist: return .list([])
            default: return .text("")
            }
        }
        switch field.kind {
        case .addresses, .tags, .checklist:
            return value.strings.map { EditValue.list($0) }
        case .flag:
            return value.bool.map { EditValue.flag($0) }
        case .time:
            guard let text = value.string else { return nil }
            // All-day dates are read as written, never moved to this clock.
            let day = String(text.prefix(10))
            if field.bound != nil, args[EditForms.allDayKey]?.bool == true, EditTime.isDay(day) {
                return .text("\(day)T00:00")
            }
            return ISODate.parse(text).map { EditValue.text(EditTime.local($0, in: zone)) }
        case .day:
            // Free text such as "tomorrow" has no place in a date picker, so it gets no field.
            guard let text = value.string, EditTime.isDay(text) else { return nil }
            return .text(text)
        case .fileName:
            return value.string.map { EditValue.text(split(path: $0).name) }
        case .choice(.folders):
            return value.string.map { EditValue.text(split(path: $0).folder) }
        case .text, .block, .when, .choice, .domain:
            return value.string.map { EditValue.text($0) }
        }
    }

    private static func split(path: String) -> (folder: String, name: String) {
        guard let slash = path.lastIndex(of: "/") else { return ("", path) }
        return (String(path[..<slash]), String(path[path.index(after: slash)...]))
    }

    // MARK: Writing

    /// The argument a changed field becomes. Nil takes it out: an emptied optional value never
    /// reaches the gate as an empty time, date or text. An emptied list of people or tags is sent
    /// empty, as the owner chose.
    private static func written(
        _ value: EditValue, as field: EditField, was: JSONValue?, allDay: Bool, in zone: TimeZone
    ) -> JSONValue? {
        switch field.kind {
        case .addresses, .tags: return .array(value.list.map { JSONValue.string($0) })
        case .flag: return .bool(value.flag)
        default: break
        }
        if field.isOptional, value.isBlank { return nil }
        switch field.kind {
        case .checklist:
            return .array(value.list.map { JSONValue.string($0) })
        case .time:
            // An all-day bound is a date. At midnight UTC every reader finds the same one.
            if allDay, field.bound != nil { return .string("\(value.text.prefix(10))T00:00:00Z") }
            return .string(EditTime.stamp(local: value.text, in: zone))
        case .fileName:
            return .string(join(split(path: was?.string ?? "").folder, value.text))
        case .choice(.folders):
            return .string(join(value.text, split(path: was?.string ?? "").name))
        default:
            return .string(value.text)
        }
    }

    private static func join(_ folder: String, _ name: String) -> String { folder.isEmpty ? name : "\(folder)/\(name)" }

    // MARK: Domains

    private static let domainKey = "domain:"
    private static let domainKinds: Set<String> = ["business", "personal", "provider"]

    /// How the gate counts each domain. None when the payload has none or they can't be read.
    private static func domainEntries(_ payload: JSONValue) -> [JSONValue] {
        let entries = payload["recipientDomains"]?.items ?? []
        let isReadable = entries.allSatisfy { entry in
            entry["domain"]?.string != nil && domainKinds.contains(entry["kind"]?.string ?? "")
        }
        return isReadable ? entries : []
    }

    /// One choice for each domain. A mail provider has none: it is always personal.
    private static func domainFields(_ payload: JSONValue) -> [EditField] {
        domainEntries(payload).compactMap { entry in
            guard let domain = entry["domain"]?.string, let kind = entry["kind"]?.string, kind != "provider" else { return nil }
            var field = EditField(domainKey + domain, domain, .domain, group: .domains)
            field.initial = .text(kind)
            return field
        }
    }

    /// The entries for domains the email still goes to. The gate refuses any other, and one the
    /// owner types here was not on the card, so it carries no answer.
    private static func domainEntries(of payload: JSONValue, stillIn args: [String: JSONValue]) -> [JSONValue] {
        let people = ["to", "cc", "bcc"].flatMap { args[$0]?.strings ?? [] }
        let used = Set(people.map { EditAccount.split($0).domain.lowercased() })
        return domainEntries(payload).filter { used.contains($0["domain"]?.string ?? "") }
    }

    private static func answered(_ entry: JSONValue, by values: [String: EditValue]) -> JSONValue {
        guard var members = entry.members, let domain = members["domain"]?.string, members["kind"]?.string != "provider",
              let picked = values[domainKey + domain]?.text, picked == "business" || picked == "personal"
        else { return entry }
        members["kind"] = .string(picked)
        return .object(members)
    }
}

/// The account an email is sent from: the connector and its address, which only ever change together.
struct EditAccount: Equatable, Sendable {
    let connector: String
    let address: String

    /// The domain is in lower case, as the gate writes it. Nil unless both are there.
    init?(connector: JSONValue?, address: JSONValue?) {
        guard let connector = connector?.string, let address = address?.string else { return nil }
        self.connector = connector
        let parts = Self.split(address)
        self.address = "\(parts.name)\(parts.domain.lowercased())"
    }

    /// "ada@example.com" as "ada@" and "example.com". Without an @ it is all domain, as the gate has it.
    static func split(_ address: String) -> (name: Substring, domain: Substring) {
        guard let at = address.lastIndex(of: "@") else { return ("", address[...]) }
        let start = address.index(after: at)
        return (address[..<start], address[start...])
    }

    /// Reads back a choice's `value`.
    init(value: String) {
        let parts = value.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        connector = String(parts.first ?? "")
        address = parts.count > 1 ? String(parts[1]) : ""
    }

    var value: String { "\(connector):\(address)" }

    /// The mail connectors eido can send from.
    static let names = ["gmail": "Gmail", "proton-mail": "Proton Mail"]

    var label: String { "\(address) (\(Self.names[connector] ?? connector))" }
}
