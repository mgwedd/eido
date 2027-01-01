import SwiftUI

/// A long text opened to read whole.
struct ApprovalReading: Equatable, Identifiable {
    let id: String
    let title: String
    let text: String
}

/// A text of any length: whole when it is short, else its start and a way to read all of it.
struct ApprovalLongText: View {
    let reading: ApprovalReading
    let read: (ApprovalReading) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let excerpt = ApprovalText.excerpt(reading.text) {
                Text(verbatim: excerpt.start).foregroundStyle(Palette.secondary)
                Button("Read the other \(excerpt.left) characters") { read(reading) }
                    .buttonStyle(.outline)
                    .accessibilityHint("Only the start is shown here")
            } else {
                Text(verbatim: reading.text).foregroundStyle(Palette.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .multilineTextAlignment(.leading)
    }
}

/// The whole of a long text, drawn a piece at a time as it scrolls.
struct ApprovalReader: View {
    let reading: ApprovalReading
    let close: () -> Void

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            Button("Back", systemImage: "chevron.left", action: close)
                .buttonStyle(.quiet)
                .padding(.leading, -10)
            Text(verbatim: reading.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
                .padding(.bottom, 14)
            ForEach(Array(ApprovalText.pieces(reading.text).enumerated()), id: \.offset) { _, piece in
                Text(verbatim: piece.isEmpty ? " " : piece)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .multilineTextAlignment(.leading)
    }
}

/// The labelled values of a payload. A name the Mac has for an id stands above it and says that it
/// is not part of what is approved.
struct ApprovalFieldList: View {
    let fields: [ApprovalField]
    let names: ApprovalNames
    let read: (ApprovalReading) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(fields) { field in row(field) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .multilineTextAlignment(.leading)
    }

    @ViewBuilder
    private func row(_ field: ApprovalField) -> some View {
        if field.named == .messages, !names.mail.isEmpty { messages(field) } else { labelled(field) }
    }

    /// The emails a change is about, each with its subject and sender where the Mac has them.
    private func messages(_ field: ApprovalField) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: field.label).font(.subheadline).foregroundStyle(Palette.muted)
                Text("As eido has them on your Mac, not part of what you approve")
                    .font(.footnote)
                    .foregroundStyle(Palette.muted)
            }
            ForEach(Array(field.lines.enumerated()), id: \.offset) { _, id in
                VStack(alignment: .leading, spacing: 2) {
                    if let mail = names.mail[id] {
                        Text(verbatim: mail.subject).foregroundStyle(Palette.ink)
                        if let sender = mail.sender {
                            AddressText("From \(sender)").font(.subheadline).foregroundStyle(Palette.secondary)
                        }
                    } else {
                        Text("eido has no name for this one").foregroundStyle(Palette.muted)
                    }
                    Text(verbatim: id).font(.footnote).foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder
    private func labelled(_ field: ApprovalField) -> some View {
        let value = VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: field.label).font(.subheadline).foregroundStyle(Palette.muted)
            if let name = names.name(of: field) {
                Text(verbatim: name).foregroundStyle(Palette.ink)
                Text("Its name now, not part of what you approve").font(.footnote).foregroundStyle(Palette.muted)
            }
            if field.named == .messages, names.isMailUnnamed {
                Text(field.lines.count == 1 ? "eido can't say which email this is" : "eido can't say which emails these are")
                    .foregroundStyle(Palette.waiting)
            }
            if field.isLong {
                ApprovalLongText(
                    reading: ApprovalReading(id: field.id, title: field.label, text: field.value), read: read)
            } else {
                AddressText(field.value)
                    .font(field.isId ? .footnote : .body)
                    .foregroundStyle(field.isId ? Palette.muted : Palette.ink)
            }
            if let remark = field.remark {
                Text(verbatim: remark).font(.footnote).foregroundStyle(Palette.waiting)
            }
        }
        // A long text keeps its own button, so its parts stay apart for VoiceOver.
        if field.isLong { value } else { value.accessibilityElement(children: .combine) }
    }
}

/// Whom approving reaches, right above the buttons, however long the page above is. A long address
/// wraps and is never cut.
struct ApprovalReach: View {
    let text: String?

    var body: some View {
        if let text {
            AddressText(text)
                .fontWeight(.medium)
                .foregroundStyle(Palette.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The people a proposal reaches, each at the end of a line of its own.
struct ApprovalPeople: View {
    let people: [ApprovalPerson]
    let state: FlowState

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(people) { person in
                FlowRow(above: state, below: person.id == people.last?.id ? nil : state) {
                    FlowNode(symbol: "person", state: state)
                } content: {
                    VStack(alignment: .leading, spacing: 2) {
                        AddressText(person.address).foregroundStyle(Palette.ink)
                        Text(verbatim: person.detail).font(.subheadline).foregroundStyle(Palette.muted)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(person.detail): \(person.address). \(state.spoken)")
            }
        }
    }
}

/// Text in or behind the proposal that tried to give eido orders. Always in view.
struct ApprovalFlag: View {
    let reasons: [String]

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: .stopped)
            VStack(alignment: .leading, spacing: 2) {
                Text("Something this was made from tried to give eido instructions. Read it closely.")
                    .foregroundStyle(Palette.stopped)
                Text(verbatim: reasons.map(ApprovalWords.flagReason).joined(separator: ", "))
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// Why it was proposed and what it was made from. None of this is part of what is approved. A note
/// eido wrote itself says why it waits, so it starts open; one the AI wrote starts folded.
struct ApprovalOrigin: View {
    let approval: CheckedApproval
    /// "Waiting 22 h"
    let waited: String?
    /// Nil away from the Mac, where the documents behind it can't be named.
    let session: Session?
    @State private var isOpen: Bool
    @State private var sources: Loader<[ApprovalReads.Source]>
    @State private var opened: ThingRef?

    init(approval: CheckedApproval, waited: String?, session: Session?) {
        self.approval = approval
        self.waited = waited
        self.session = session
        let ids = approval.prepared.documentIds
        _isOpen = State(initialValue: approval.prepared.rationaleFrom == "gate")
        let refused: @MainActor () async -> Bool = { await session?.refused() ?? false }
        _sources = State(initialValue: Loader<[ApprovalReads.Source]>(onRefused: refused) {
            guard let core = session?.core else { return [] }
            return try await ApprovalReads.sources(ids, core: core)
        })
    }

    private var ids: [String] { approval.prepared.documentIds }

    var body: some View {
        DisclosureGroup(isExpanded: $isOpen) {
            VStack(alignment: .leading, spacing: 16) {
                if approval.prepared.party != "eido" {
                    Text(verbatim: "\(ActivityRunWords.party(approval.prepared.party)) asked for this")
                        .foregroundStyle(Palette.secondary)
                }
                if let rationale = ApprovalFacts.rationale(approval.prepared) { note(rationale) }
                if !ids.isEmpty { madeFrom }
                if approval.prepared.editedFrom != nil {
                    Text("Edited from an earlier version").foregroundStyle(Palette.secondary)
                }
                if let waited { Text(verbatim: waited).foregroundStyle(Palette.muted) }
            }
            .font(.subheadline)
            .frame(maxWidth: .infinity, alignment: .leading)
            .multilineTextAlignment(.leading)
            .padding(.top, 8)
        } label: {
            Text("Where this came from").foregroundStyle(Palette.ink).leadingLines().frame(minHeight: 44)
        }
        .tint(Palette.muted)
        .multilineTextAlignment(.leading)
        .sheet(item: $opened) { ref in
            if let session { ThingScreen(ref: ref, session: session) }
        }
    }

    private func note(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(approval.prepared.rationaleFrom == "gate" ? "Written by eido" : "Written by the AI, so check it")
                .foregroundStyle(Palette.muted)
            Text(verbatim: ApprovalText.visible(text)).foregroundStyle(Palette.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    private var madeFrom: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(ids.count == 1 ? "Made from 1 document" : "Made from \(ids.count) documents")
                .foregroundStyle(Palette.muted)
            if session != nil {
                Loaded(loader: sources) { found in
                    ThingRows {
                        ForEach(found) { source in
                            ThingRow(
                                title: ApprovalText.line(source.name ?? "Untitled"), opens: true,
                                action: { opened = ThingRef(.document, ["id": source.sha256]) },
                                leading: {
                                    Image(systemName: "doc.text").foregroundStyle(Palette.muted).accessibilityHidden(true)
                                })
                        }
                    }
                }
            }
        }
        .task { if session != nil, sources.value == nil { await sources.refresh() } }
    }
}
