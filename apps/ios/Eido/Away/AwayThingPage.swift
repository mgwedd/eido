import SwiftUI

/// One thing of the copy to read: an email or a day of texts with the rest of its conversation, or a
/// payment, a document, an event or a to-do.
struct AwayThingPage: View {
    let thing: AwayThing
    let away: AwayModel
    let library: PocketLibrary

    static func title(_ area: PocketArea) -> String {
        switch area {
        case .email: "Email"
        case .texts: "Texts"
        case .calendar: "Event"
        case .todos: "To-do"
        case .money: "Payment"
        case .docs: "Document"
        default: PocketWords.name(area)
        }
    }

    var body: some View {
        AwayReading(
            library: library, what: "\(thing.area.rawValue) \(thing.ref)", inset: 20, read: { try await $0.find(thing) }
        ) { item in
            if let item {
                page(item)
            } else {
                EmptyNote(text: "This is not in the copy any more.").padding(20)
            }
        }
    }

    private func page(_ item: PocketItem) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if Self.isTalk(item.row) {
                    AwayTalk(item: item, library: library)
                } else {
                    AwayFacts(item: item)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if Self.isTalk(item.row) { reply(item.row) }
        }
    }

    /// It can be part of a conversation, and be answered.
    static func isTalk(_ row: PocketRow) -> Bool {
        (row.area == .email || row.area == .texts) && row.facts["of"] == nil
    }

    private func reply(_ row: PocketRow) -> some View {
        Button("Reply", systemImage: "arrowshape.turn.up.left") {
            away.writing = AwayWriting(.reply(AwayThing(row), about: row.title ?? row.who))
        }
        .buttonStyle(.primaryWide)
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .background(Palette.background)
    }
}

// MARK: - Conversations

/// A conversation, oldest first, with the part that was opened unfolded. The rest of it comes in as the
/// months it lies in are read.
private struct AwayTalk: View {
    let item: PocketItem
    let library: PocketLibrary
    @State private var others: [PocketItem] = []
    @State private var isWhole = false
    @State private var unfolded: Set<String> = []

    private var parts: [PocketItem] {
        AwayTalkOrder.merged([item], with: others)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let title = item.row.title, item.row.area == .email {
                Text(verbatim: ApprovalText.line(title))
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
            }
            ForEach(parts) { part in
                if part.row.area == .texts {
                    AwayDayOfTexts(item: part)
                } else {
                    AwayLetter(item: part, isOpen: isOpen(part)) { toggle(part) }
                }
            }
            if !isWhole {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Looking for the rest of it").font(.subheadline).foregroundStyle(Palette.muted)
                }
                .frame(minHeight: 44)
                .accessibilityElement(children: .combine)
            }
        }
        .task(id: ObjectIdentifier(library)) { await follow() }
    }

    private func follow() async {
        isWhole = false
        var found: [PocketItem] = []
        do {
            for try await more in library.thread(of: item.row) {
                found = AwayTalkOrder.merged(found, with: more)
                others = found
            }
        } catch PocketError.closed {
            // A newer copy is read instead.
            return
        } catch {
            // What was found so far stays.
        }
        if !Task.isCancelled { isWhole = true }
    }

    private func isOpen(_ part: PocketItem) -> Bool {
        // The one that was opened starts unfolded, and the others folded.
        unfolded.contains(part.row.ref) != (part.row.ref == item.row.ref)
    }

    private func toggle(_ part: PocketItem) {
        if unfolded.contains(part.row.ref) { unfolded.remove(part.row.ref) } else { unfolded.insert(part.row.ref) }
    }
}

/// Puts the pieces of a conversation in order as they are found.
enum AwayTalkOrder {
    /// Each once, oldest first.
    static func merged(_ first: [PocketItem], with second: [PocketItem]) -> [PocketItem] {
        var seen: Set<String> = []
        return (first + second).filter { seen.insert($0.row.ref).inserted }.sorted {
            ($0.row.date ?? .distantPast, $0.row.ref) < ($1.row.date ?? .distantPast, $1.row.ref)
        }
    }
}

/// An email of a conversation: one line while it is folded, and all of it once it is open.
private struct AwayLetter: View {
    let item: PocketItem
    let isOpen: Bool
    let toggle: () -> Void

    private var row: PocketRow { item.row }
    private var sender: String {
        row.facts["fromMe"]?.bool == true ? "You" : row.who.map(ApprovalText.line) ?? "Unknown sender"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: toggle) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        AddressText(sender, keepsParts: true).font(.body.weight(.medium)).foregroundStyle(Palette.ink)
                        if let date = row.date {
                            Text(verbatim: PocketWords.sentence(date)).font(.subheadline).foregroundStyle(Palette.muted)
                        }
                        if !isOpen, let opening = row.opening {
                            Text(verbatim: PocketText.flat(opening, most: 120)).foregroundStyle(Palette.secondary).lineLimit(2)
                        }
                    }
                    .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.muted)
                        .rotationEffect(.degrees(isOpen ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.press)
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            if isOpen { whole }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.border) }
    }

    @ViewBuilder
    private var whole: some View {
        ForEach(AwayFacts.people(row), id: \.label) { FactLine(label: $0.label, value: $0.value) }
        AwayText(item: item)
        AwayAttachments(row: row)
    }
}

/// A day of texts as they went back and forth, with the owner's on their side.
private struct AwayDayOfTexts: View {
    let item: PocketItem

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let date = item.row.date {
                Text(verbatim: PocketWords.day(date))
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity)
                    .accessibilityAddTraits(.isHeader)
            }
            if let body = item.body {
                let day = PocketTexts(body, on: item.row.date)
                ForEach(day.lines) { line in bubble(line, isFirst: isFirst(line, in: day.lines)) }
            }
            AwayStays(row: item.row)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// The first of several by the same person in a row says who it is.
    private func isFirst(_ line: PocketTexts.Line, in lines: [PocketTexts.Line]) -> Bool {
        line.id == 0 || lines[line.id - 1].who != line.who
    }

    private func bubble(_ line: PocketTexts.Line, isFirst: Bool) -> some View {
        let who = line.isMine ? "You" : ApprovalText.line(line.who)
        let time = line.time?.formatted(date: .omitted, time: .shortened)
        return VStack(alignment: line.isMine ? .trailing : .leading, spacing: 2) {
            if isFirst, !who.isEmpty, !line.isMine {
                Text(verbatim: who).font(.footnote).foregroundStyle(Palette.muted)
            }
            Text(verbatim: ApprovalText.withoutUnseen(line.text))
                .foregroundStyle(Palette.ink)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(line.isMine ? Palette.well : Palette.card, in: RoundedRectangle(cornerRadius: 18))
                .overlay { if !line.isMine { RoundedRectangle(cornerRadius: 18).strokeBorder(Palette.border) } }
            if let time { Text(verbatim: time).font(.caption).foregroundStyle(Palette.muted) }
        }
        .frame(maxWidth: .infinity, alignment: line.isMine ? .trailing : .leading)
        .padding(line.isMine ? .leading : .trailing, 40)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([who, line.text, time].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

// MARK: - Everything else

/// A payment, a document, an event or a to-do: what is known of it, then its text.
private struct AwayFacts: View {
    struct Fact: Equatable {
        let label: String
        let value: String
    }

    let item: PocketItem
    private var row: PocketRow { item.row }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: AwayRowWords(row).title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let amount = AwayRowWords.amount(row) {
                Text(verbatim: amount.shown)
                    .font(.title2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(Palette.ink)
                    .accessibilityLabel(amount.spoken)
            }
        }
        ForEach(Self.facts(row), id: \.label) { FactLine(label: $0.label, value: $0.value) }
        AwayText(item: item)
        AwayAttachments(row: row)
    }

    private static func said(_ label: String, _ value: String?) -> Fact? {
        guard let value, !value.isEmpty else { return nil }
        return Fact(label: label, value: value)
    }

    /// Who is on an email. A detail that the rules hide is not there.
    static func people(_ row: PocketRow) -> [Fact] {
        func all(_ key: String) -> String? { row.facts[key]?.strings?.map(ApprovalText.line).joined(separator: "\n") }
        return [
            said("From", row.facts["from"]?.string.map(ApprovalText.line)), said("To", all("to")), said("Cc", all("cc")),
        ].compactMap { $0 }
    }

    private static func facts(_ row: PocketRow) -> [Fact] {
        let when = row.date.map { PocketWords.sentence($0) }
        switch row.area {
        case .calendar:
            let day = row.date.map { PocketWords.day($0) }
            return [
                said("When", [day, AwayRowWords.times(row)].compactMap { $0 }.joined(separator: ", ")),
                said("Where", row.facts["place"]?.string.map(ApprovalText.line)),
                said("Calendar", row.facts["calendar"]?.string.map(ApprovalText.line)),
            ].compactMap { $0 }
        case .todos:
            return [
                said("Due", row.due.map { PocketWords.day($0) }), said("State", row.isOpen ? "Open" : "Done"),
            ].compactMap { $0 }
        case .money:
            return [
                said("Date", row.date.map { PocketWords.day($0) }), said("For", row.who == nil ? nil : row.title.map(ApprovalText.line)),
                said("Account", row.facts["account"]?.string.map(ApprovalText.line)),
            ].compactMap { $0 }
        case .email:
            return people(row) + [said("Date", when)].compactMap { $0 }
        default:
            return [
                said("Kind", DocumentText.kind(type: row.facts["type"]?.string, mime: row.facts["mime"]?.string ?? "")),
                said("Kept from", DocumentText.place(row.source)), said("Date", when),
            ].compactMap { $0 }
        }
    }
}

/// The text of a thing, or that it stayed on the Mac.
private struct AwayText: View {
    let item: PocketItem

    var body: some View {
        if let body = item.body, !body.isEmpty { LongText(lines: [body], title: nil) }
        if item.row.facts["cut"]?.bool == true {
            Text("It goes on, on your Mac.").modifier(Aside())
        }
        AwayStays(row: item.row)
    }
}

/// Says what of a thing the owner's rules left on the Mac.
private struct AwayStays: View {
    let row: PocketRow

    var body: some View {
        if let words = PocketWords.stays(row) {
            HStack(spacing: 2) {
                Label { Text(verbatim: words) } icon: { Image(systemName: "laptopcomputer").accessibilityHidden(true) }
                    .foregroundStyle(Palette.secondary)
                Tip(about: "About what stays on your Mac",
                    text: "Your rules let only this much of it come along. When your Mac is there, you read the rest in eido.")
            }
        }
    }
}

/// What came with an email. The copy has the names, and the Mac the files.
private struct AwayAttachments: View {
    let row: PocketRow

    var body: some View {
        if let files = row.facts["attachments"]?.strings, !files.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Attached, on your Mac").font(.footnote).foregroundStyle(Palette.muted)
                ForEach(Array(files.enumerated()), id: \.offset) { _, name in
                    Label { Text(verbatim: ApprovalText.line(name)) } icon: { Image(systemName: "paperclip").accessibilityHidden(true) }
                        .foregroundStyle(Palette.secondary)
                }
            }
        }
    }
}
