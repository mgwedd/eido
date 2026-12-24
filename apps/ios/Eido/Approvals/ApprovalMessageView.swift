import SwiftUI

/// A message drawn as its own path: from the account it leaves, through the text, to each person.
/// The path is dashed until it has gone.
struct ApprovalMessageView: View {
    let message: ApprovalMessage
    let state: FlowState
    let session: Session
    let read: (ApprovalReading) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            sender
            text
            if message.people.isEmpty {
                Text("It names nobody to send it to").foregroundStyle(Palette.stopped).padding(.top, 12)
            } else {
                ApprovalPeople(people: message.people, state: state)
            }
        }
    }

    private var sender: some View {
        FlowRow(above: nil, below: state) {
            FlowNode(symbol: "person.fill")
        } content: {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: message.sender).foregroundStyle(Palette.ink)
                if let detail = message.senderDetail {
                    Text(verbatim: detail).font(.subheadline).foregroundStyle(Palette.muted)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("From \([message.sender, message.senderDetail].compactMap { $0 }.joined(separator: ", "))")
    }

    private var text: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let subject = message.subject {
                Text(verbatim: subject)
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .accessibilityLabel("Subject: \(subject)")
            }
            if let words = message.text {
                ApprovalLongText(
                    reading: ApprovalReading(id: "message", title: message.subject ?? "The whole text", text: words),
                    read: read)
            } else {
                Text("No note of yours").foregroundStyle(Palette.muted)
            }
            if let original = message.original {
                ApprovalOriginalView(original: original, session: session, read: read)
            }
        }
        .multilineTextAlignment(.leading)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay {
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(state.color, style: state == .waiting ? .flowWaiting : .flow)
        }
    }
}

/// The earlier email behind a reply or a forward, read from the Mac. It is not in the proposal, so
/// it says what it is and may be missing.
struct ApprovalOriginalView: View {
    let original: ApprovalMessage.Original
    let session: Session
    let read: (ApprovalReading) -> Void
    @State private var loader: Loader<ApprovalReads.Original>

    init(original: ApprovalMessage.Original, session: Session, read: @escaping (ApprovalReading) -> Void) {
        self.original = original
        self.session = session
        self.read = read
        let core = session.core
        let id = original.documentId
        _loader = State(initialValue: session.loader { try await ApprovalReads.original(id, core: core) })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Rectangle().fill(Palette.border).frame(height: 1).accessibilityHidden(true)
            Text(original.use == .forwarded
                ? "The original email goes with it, with its attachments"
                : "The email this answers")
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            Loaded(loader: loader) { found in details(found) }
        }
        .task { if loader.value == nil { await loader.refresh() } }
    }

    private func details(_ found: ApprovalReads.Original) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !found.signs.isEmpty { phishing(found.signs) }
            VStack(alignment: .leading, spacing: 2) {
                if let subject = found.subject, !subject.isEmpty { Text(verbatim: subject).foregroundStyle(Palette.ink) }
                Text(verbatim: "From \(found.sender)").font(.subheadline).foregroundStyle(Palette.muted)
                if let date = found.date {
                    Text(verbatim: ApprovalClock.device.moment(date)).font(.subheadline).foregroundStyle(Palette.muted)
                }
            }
            .accessibilityElement(children: .combine)
            ApprovalLongText(
                reading: ApprovalReading(id: "original", title: found.subject ?? "The original", text: found.text),
                read: read)
            if found.isCut {
                Text("Its end is too long to show here").font(.subheadline).foregroundStyle(Palette.muted)
            }
            ForEach(Array(found.attachments.enumerated()), id: \.offset) { _, name in
                Label { Text(verbatim: name) } icon: { Image(systemName: "paperclip").accessibilityHidden(true) }
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(
                        original.use == .forwarded ? "Attachment, goes with it: \(name)" : "Attachment: \(name)")
            }
        }
    }

    private func phishing(_ signs: [String]) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: .stopped)
            VStack(alignment: .leading, spacing: 2) {
                Text("This email has signs of phishing").foregroundStyle(Palette.stopped)
                Text(verbatim: signs.map(ApprovalWords.phishingSign).joined(separator: ", "))
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
