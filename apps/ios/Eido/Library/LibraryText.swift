import Foundation

/// Dates as the lists show them.
enum LibraryDate {
    /// "Dec 5", and the year when it is not this one. A moment is told in the owner's time zone; a
    /// date with no time is the same day everywhere.
    static func day(
        _ text: String?, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> String? {
        guard let text else { return nil }
        if let moment = ISODate.parse(text) { return label(moment, now: now, locale: locale, timeZone: timeZone) }
        guard let date = ISODate.parse("\(text)T00:00:00Z") else { return nil }
        return label(date, now: now, locale: locale, timeZone: .gmt)
    }

    /// The day a bank posted a transaction. Stored as midnight UTC, so it is read there: another
    /// zone would shift it by a day.
    static func posted(_ text: String, now: Date = Date(), locale: Locale = .current) -> String {
        guard let date = ISODate.parse(text) else { return day(text, now: now, locale: locale) ?? text }
        return label(date, now: now, locale: locale, timeZone: .gmt)
    }

    /// "Dec 5 at 9:12 AM", for a message.
    static func moment(_ text: String?, locale: Locale = .current, timeZone: TimeZone = .current) -> String? {
        guard let date = text.flatMap(ISODate.parse) else { return nil }
        return date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale, timeZone: timeZone))
    }

    private static func label(_ date: Date, now: Date, locale: Locale, timeZone: TimeZone) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let style = Date.FormatStyle(locale: locale, timeZone: timeZone).month(.abbreviated).day()
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return date.formatted(sameYear ? style : style.year())
    }
}

/// Amounts from whole minor units. No binary fraction ever holds one.
enum LibraryMoney {
    /// "$84.12", with no sign. A currency that is not a three-letter code is written after the number.
    static func plain(minor: Int, currency: String, locale: Locale = .current) -> String {
        let value = Decimal(sign: .plus, exponent: -2, significand: Decimal(minor.magnitude))
        guard isCode(currency) else {
            let number = value.formatted(Decimal.FormatStyle(locale: locale).precision(.fractionLength(2)))
            return "\(number) \(ApprovalText.line(currency))"
        }
        return value.formatted(
            Decimal.FormatStyle.Currency(code: currency, locale: locale).precision(.fractionLength(2)))
    }

    static func isCode(_ currency: String) -> Bool {
        currency.utf8.count == 3 && currency.utf8.allSatisfy { (0x41...0x5A).contains($0) }
    }

    /// "−$84.12" for money out, "+$2,900.00" for money in.
    static func signed(minor: Int, currency: String, locale: Locale = .current) -> String {
        let sign = minor < 0 ? "\u{2212}" : minor > 0 ? "+" : ""
        return sign + plain(minor: minor, currency: currency, locale: locale)
    }

    /// The same with the direction in words, for VoiceOver.
    static func spoken(minor: Int, currency: String, locale: Locale = .current) -> String {
        let amount = plain(minor: minor, currency: currency, locale: locale)
        return minor < 0 ? "\(amount) out" : minor > 0 ? "\(amount) in" : amount
    }
}

/// What a document is, where it came from and what it is called. Its name, its kind and the facts in it
/// are someone else's text, so each goes on screen through `ApprovalText`.
enum DocumentText {
    private static let kinds: [String: String] = [
        "application/x-eido-things-todo": "To-do",
        "application/x-eido-calendar-event": "Event",
        "application/x-eido-message": "Text message",
        "application/x-eido-proton-skipped": "Email, not read",
        "application/x-eido-mail-not-read": "Email, not read",
        "message/rfc822": "Email",
        "application/pdf": "PDF",
        "text/plain": "Text",
        "text/markdown": "Text",
    ]

    /// The sources core has other names for than the connections they come through.
    private static let sources = ["proton": "Proton Mail", "proton-drive": "Proton Drive", "upload": "Uploads"]

    static func isMail(_ mime: String) -> Bool { mime == "message/rfc822" }
    static func isMessage(_ mime: String) -> Bool { isMail(mime) || mime == "application/x-eido-message" }

    /// What it was read as or set to, else what kind of file it is.
    static func kind(type: String?, mime: String) -> String {
        if let type, !type.isEmpty { return ApprovalText.line(type) }
        return kinds[mime] ?? (mime.hasPrefix("image/") ? "Picture" : "File")
    }

    /// Where something came from, by the name people know it by.
    static func place(_ source: String) -> String { sources[source] ?? KnownConnector.name(source) }

    static func source(_ source: String, mime: String) -> String {
        guard !isMail(mime), mime != "application/x-eido-mail-not-read" else { return place(source) }
        switch source {
        case "gmail": return "Gmail attachment"
        case "proton": return "Proton attachment"
        default: return place(source)
        }
    }

    static func title(name: String?, source: String) -> String {
        if let name, !name.isEmpty { return ApprovalText.line(name) }
        return "Untitled, from \(place(source))"
    }

    /// The line under a title in the list: "Insurance policy, Dec 5".
    static func detail(
        of document: DocumentSummary, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> String {
        let date = LibraryDate.day(
            document.occurredAt ?? document.ingestedAt, now: now, locale: locale, timeZone: timeZone)
        return [kind(type: document.type, mime: document.mime), date].compactMap { $0 }.joined(separator: ", ")
    }

    static func title(of file: DocumentThread.Attachment) -> String {
        file.name.isEmpty ? "Unnamed file" : ApprovalText.line(file.name)
    }

    /// The line under something a document asks for: "Harbor Marina, due Jan 5".
    static func detail(
        of obligation: StoredDocument.Linked.Obligation, now: Date = Date(), locale: Locale = .current
    ) -> String {
        [obligation.party.map(ApprovalText.line), LibraryDate.day(obligation.dueAt, now: now, locale: locale).map { "due \($0)" }]
            .compactMap { $0 }.joined(separator: ", ")
    }

    private static let labels = [
        "party": "From", "amount": "Total", "due_date": "Due", "action": "To do", "reference_number": "Reference",
    ]

    struct Fact: Equatable, Sendable {
        let label: String
        let value: String
        let isConfirmed: Bool
    }

    /// The facts core read, each once. One found twice counts as confirmed when either is.
    static func facts(
        of extractions: [StoredDocument.Extraction], now: Date = Date(), locale: Locale = .current
    ) -> [Fact] {
        var facts: [Fact] = []
        for field in extractions.flatMap(\.fields) {
            let label = labels[field.field] ?? "Also"
            let value = Self.value(of: field, now: now, locale: locale)
            if let index = facts.firstIndex(where: { $0.label == label && $0.value == value }) {
                if field.verified { facts[index] = Fact(label: label, value: value, isConfirmed: true) }
            } else {
                facts.append(Fact(label: label, value: value, isConfirmed: field.verified))
            }
        }
        return facts
    }

    private static func value(of field: DocumentField, now: Date, locale: Locale) -> String {
        switch field.value {
        case .money(let minor, let currency):
            LibraryMoney.plain(minor: minor, currency: currency, locale: locale)
        case .text(let text) where field.field == "due_date":
            LibraryDate.day(text, now: now, locale: locale, timeZone: .gmt) ?? ApprovalText.line(field.raw)
        case .text, .other, nil:
            ApprovalText.line(field.raw)
        }
    }

    /// The text in pieces of at most `length` scalars, so a long document is drawn a piece at a time.
    /// What nobody can see in it, which newsletters are padded with, is left out.
    static func pages(_ lines: [String], length: Int = 4000) -> [String] {
        guard !lines.isEmpty else { return [] }
        return ApprovalText.pieces(ApprovalText.withoutUnseen(lines.joined(separator: "\n")), characters: length)
    }

    /// Someone named by a message, always with the address: the name alone can say anything.
    static func party(_ party: DocumentThread.Party) -> String {
        let known = [party.name, party.address].compactMap { $0 }.filter { !$0.isEmpty }
        return known.isEmpty ? "Unknown sender" : ApprovalText.line(known.joined(separator: ", "))
    }

    static func warning(_ kind: String) -> String {
        switch kind {
        case "spf_fail": "It came from a server its domain does not allow"
        case "dkim_fail": "Its signature does not check out"
        case "dmarc_fail": "The sender's domain does not vouch for it"
        case "display_name_address": "The sender's name shows another address"
        case "reply_to_domain": "Replies would go to another domain"
        case "punycode_domain": "The sender's domain is written in coded letters"
        case "mixed_script_domain": "The sender's domain mixes alphabets"
        case "lookalike_domain": "The sender's domain looks like one you write to"
        case "link_mismatch": "A link shows one domain and goes to another"
        default: "Something else about it looks wrong"
        }
    }
}

/// What a stored chat is called, and the line under it.
enum PastChatText {
    /// Core's own id for the chat that a question with no chat goes to.
    static let mainChat = "ask"

    static func title(_ chat: PastChat) -> String {
        if let title = chat.title, !title.isEmpty { return ApprovalText.line(title) }
        return chat.id == mainChat ? "Main chat" : "Untitled chat"
    }

    static func detail(
        _ chat: PastChat, now: Date = Date(), locale: Locale = .current, timeZone: TimeZone = .current
    ) -> String {
        let documents = chat.documentCount.map { $0 == 1 ? "1 document" : "\($0) documents" }
        let date = LibraryDate.day(chat.lastActivityAt, now: now, locale: locale, timeZone: timeZone)
        return [date, documents, chat.archived ? "read only" : nil].compactMap { $0 }.joined(separator: ", ")
    }
}
