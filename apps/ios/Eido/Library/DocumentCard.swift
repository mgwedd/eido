import SwiftUI

/// One document to read: what eido knows about it, then its text. A message starts with who sent
/// it and any sign of phishing.
struct DocumentCard: View {
    let session: Session
    let id: String
    @State private var loader: Loader<DocumentRead>

    init(session: Session, id: String) {
        self.session = session
        self.id = id
        let core = session.core
        _loader = State(initialValue: session.loader { try await DocumentRead.read(id, core: core) })
    }

    var body: some View {
        Loaded(loader: loader) { read in
            switch read {
            case .gone: EmptyNote(text: "eido no longer has this document.")
            case .found(let page): DocumentPageView(page: page, session: session)
            }
        }
        .reads(loader, in: session)
        .thingTitle(title)
    }

    private var title: String? {
        guard case .found(let page) = loader.value else { return nil }
        return DocumentText.title(name: page.document.document.name, source: page.document.document.source)
    }
}

private struct DocumentPageView: View {
    let page: DocumentPage
    let session: Session

    private var summary: DocumentSummary { page.document.document }
    private var isMail: Bool { DocumentText.isMail(summary.mime) }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if isMail { MailCheck(warnings: page.warnings) }
            if let message = page.message { MessageHead(message: message, session: session) }
            facts
            LongText(lines: page.document.lines.map(\.text))
            LinkedThings(linked: page.document.linked, session: session)
            if let file = FileLocation(source: summary.source, sourceRef: summary.sourceRef) {
                TrashSection(file: file, session: session)
            }
        }
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: 12) {
            FactLine(label: "Kind", value: DocumentText.kind(type: summary.type, mime: summary.mime))
            FactLine(label: "Kept from", value: DocumentText.source(summary.source, mime: summary.mime))
            if page.message == nil, let date = LibraryDate.day(summary.occurredAt ?? summary.ingestedAt) {
                FactLine(label: "Date", value: date)
            }
            FactLine(label: "For", value: summary.entity.name)
            let read = DocumentText.facts(of: page.document.extractions)
            ForEach(read.indices, id: \.self) { index in
                FactLine(label: read[index].label, value: read[index].value, isConfirmed: read[index].isConfirmed)
            }
        }
    }
}

/// One thing known, under a small label. A fact nobody has confirmed says so.
private struct FactLine: View {
    let label: String
    let value: String
    var isConfirmed = true

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: label).font(.footnote).foregroundStyle(Palette.muted)
            Text(verbatim: value).foregroundStyle(Palette.ink)
            if !isConfirmed {
                HStack(spacing: 6) {
                    StateDot(state: .waiting)
                    Text("Not confirmed").font(.footnote).foregroundStyle(Palette.waiting)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Signs that a message is not what it says it is, or that it could not be checked.
private struct MailCheck: View {
    let warnings: [MailWarning]?

    var body: some View {
        if let warnings {
            if !warnings.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    heading("This message has signs of phishing.")
                    ForEach(warnings.indices, id: \.self) { index in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: DocumentText.warning(warnings[index].kind)).foregroundStyle(Palette.ink)
                            if let detail = warnings[index].detail {
                                Text(verbatim: detail).font(.footnote.monospaced()).foregroundStyle(Palette.muted)
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        } else {
            heading("This message could not be checked for signs of phishing.")
        }
    }

    private func heading(_ text: String) -> some View {
        Label { Text(verbatim: text) } icon: { Image(systemName: "exclamationmark.triangle") }
            .font(.body.weight(.medium))
            .foregroundStyle(Palette.waiting)
    }
}

private struct MessageHead: View {
    let message: DocumentThread.Message
    let session: Session

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            FactLine(label: "From", value: message.fromOwner ? "You" : DocumentText.party(message.sender))
            if !message.to.isEmpty { FactLine(label: "To", value: names(message.to)) }
            if !message.cc.isEmpty { FactLine(label: "Cc", value: names(message.cc)) }
            if let date = LibraryDate.moment(message.date) { FactLine(label: "Sent", value: date) }
            if !message.attachments.isEmpty { files }
        }
    }

    private func names(_ parties: [DocumentThread.Party]) -> String {
        parties.map(DocumentText.party).joined(separator: "\n")
    }

    private var files: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Attached").font(.footnote).foregroundStyle(Palette.muted)
            ThingRows {
                ForEach(message.attachments.indices, id: \.self) { index in
                    let file = message.attachments[index]
                    ThingRow(
                        title: file.name.isEmpty ? "Unnamed file" : file.name,
                        detail: file.documentId == nil ? "Only its name is kept" : nil,
                        opens: file.documentId != nil, action: opener(of: file)
                    ) {
                        Image(systemName: "paperclip").foregroundStyle(Palette.muted)
                    }
                }
            }
        }
    }

    private func opener(of file: DocumentThread.Attachment) -> (() -> Void)? {
        guard let id = file.documentId else { return nil }
        return { session.chat.show(ThingRef(.document, ["id": id])) }
    }
}

/// A text of any length, drawn a piece at a time so that a long one does not hold up the chat.
private struct LongText: View {
    let pages: [String]
    @State private var shown = 1

    init(lines: [String]) { pages = DocumentText.pages(lines) }

    var body: some View {
        if pages.isEmpty {
            EmptyNote(text: "There is no text to show from this file.")
        } else {
            VStack(alignment: .leading, spacing: 0) {
                PartTitle(text: "Text").padding(.bottom, 8)
                ForEach(0..<min(shown, pages.count), id: \.self) { index in
                    Text(verbatim: pages[index])
                        .foregroundStyle(Palette.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if shown < pages.count {
                    Button("Show more of the text") { shown += 2 }.buttonStyle(.outline).padding(.top, 12)
                }
            }
        }
    }
}

/// The bills and dates found in this document, and the documents that belong with it.
private struct LinkedThings: View {
    let linked: StoredDocument.Linked?
    let session: Session

    var body: some View {
        if let linked, !linked.obligations.isEmpty || !linked.documents.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                PartTitle(text: "Goes with")
                ThingRows {
                    ForEach(linked.obligations) { obligation in
                        ThingRow(
                            title: obligation.action, detail: detail(of: obligation), opens: true,
                            action: { session.chat.show(ThingRef(.bills, ["obligation": "\(obligation.id)"])) }
                        ) {
                            Image(systemName: "dollarsign.circle").foregroundStyle(Palette.muted)
                        }
                    }
                    ForEach(linked.documents) { document in
                        ThingRow(
                            title: DocumentText.title(name: document.name, source: document.source), opens: true,
                            action: { session.chat.show(ThingRef(.document, ["id": document.id])) }
                        ) {
                            Image(systemName: "doc.text").foregroundStyle(Palette.muted)
                        }
                    }
                }
            }
        }
    }

    private func detail(of obligation: StoredDocument.Linked.Obligation) -> String {
        [obligation.party, LibraryDate.day(obligation.dueAt).map { "due \($0)" }]
            .compactMap { $0 }.joined(separator: ", ")
    }
}

/// A file on the Mac can be moved to the Trash, once the owner approves it.
private struct TrashSection: View {
    let file: FileLocation
    let session: Session
    @State private var request = TrashRequest()

    private var waitingIntent: String? {
        if case .waiting(let intent) = request.state { return intent }
        return file.waiting(in: session.waiting.items)
    }

    var body: some View {
        content.onChange(of: session.waiting.items.map(\.id)) { old, new in
            request.waitingChanged(from: old, to: new)
        }
    }

    @ViewBuilder
    private var content: some View {
        if let intent = waitingIntent {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    StateDot(state: .waiting)
                    Text("Moving it to the Trash waits for you").foregroundStyle(Palette.waiting)
                }
                .accessibilityElement(children: .combine)
                Button("Review") { session.chat.show(ThingRef(.waiting, ["intent": intent])) }.buttonStyle(.primary)
            }
        } else {
            switch request.state {
            case .ready:
                askButton
            case .asking, .waiting:
                WaitNote()
            case .answered(let intent):
                Button("See what became of moving it") {
                    session.chat.show(ThingRef(.done, ["intent": intent]))
                }
                .buttonStyle(.outline)
            case .done:
                HStack(spacing: 10) {
                    StateDot(state: .done)
                    Text("Moved to the Trash").foregroundStyle(Palette.ink)
                }
                .accessibilityElement(children: .combine)
            case .refused:
                ProblemNote(text: "eido turned this down. Nothing will be moved.", action: ("Try again", { ask() }))
            case .unknown:
                ProblemNote(
                    text: "No answer came back, so this may or may not wait for you.",
                    action: ("Check what waits", { session.chat.show(ThingRef(.waiting)) }))
            }
        }
    }

    private var askButton: some View {
        Button("Move to Trash", systemImage: "trash", action: ask).buttonStyle(.outline)
    }

    private func ask() {
        Task {
            await request.ask(file, core: session.core, onRefused: session.refused)
            session.changed()
        }
    }
}
