import SwiftUI

/// A change that was altered before it could run: what the owner approved, what it said afterwards
/// with the changed words marked, and the way on. Nothing is signed here.
struct AlteredView: View {
    /// Nil when it could not be read. Then only what is certain is said.
    let copy: AlteredCopy?
    let kind: String
    let isIdle: Bool
    let isDemo: Bool
    let again: (AlteredCopy) -> Void
    let discard: (String) -> Void
    /// The text that is open to read whole.
    @State private var reading: AlteredReading?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(copy?.headline ?? "It changed after you approved it")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let copy {
                approved(copy)
                if !copy.isIntact { altered(copy) }
            }
            Text(copy?.outcome ?? ActivityIssue.nothingHappened(kind)).font(.subheadline).foregroundStyle(Palette.muted)
            if isIdle, copy?.isSettled != true { choices }
        }
        .sheet(item: $reading) { AlteredReader(reading: $0, isDemo: isDemo) }
    }

    private var choices: some View {
        ActivityChoices {
            Button("Discard") { discard(copy?.kind ?? kind) }.buttonStyle(.outlineWide)
            if let copy, copy.altered.canResend {
                Button(resend(copy)) { again(copy) }
                    .buttonStyle(.primaryWide)
                    .accessibilityHint("Opens it for you to approve again")
            }
        }
    }

    private func resend(_ copy: AlteredCopy) -> String {
        if copy.approved == nil { return "Review it again" }
        return ActivityWords.sends(copy.kind) ? "Send what I approved" : "Do what I approved"
    }

    @ViewBuilder
    private func approved(_ copy: AlteredCopy) -> some View {
        if let text = copy.altered.approved {
            VStack(alignment: .leading, spacing: 6) {
                AlteredCard(title: approvedTitle(copy), isAltered: false) {
                    if copy.approved != nil {
                        ForEach(copy.fields.filter { $0.isMain || $0.isChanged }) { field in
                            view(field, field.text.was, isAltered: false)
                        }
                    } else {
                        raw(text, isAltered: false)
                    }
                }
                Text("Your Mac matched this copy to your approval.").font(.footnote).foregroundStyle(Palette.muted)
            }
        }
    }

    private func approvedTitle(_ copy: AlteredCopy) -> String {
        guard let at = copy.altered.approvedAt else { return "You approved this" }
        return "You approved this \u{00B7} \(ActivityTime.dayTime(at))"
    }

    private func altered(_ copy: AlteredCopy) -> some View {
        AlteredCard(title: copy.altered.approved == nil ? "It says this now" : "Then it said this", isAltered: true) {
            if copy.current == nil {
                raw(copy.altered.became, isAltered: true)
            } else if copy.approved == nil {
                ForEach(copy.fields) { field in
                    view(field, field.text.now, isAltered: true)
                }
            } else {
                changes(copy.fields.filter(\.isChanged))
            }
        }
    }

    @ViewBuilder
    private func changes(_ changed: [ComparedField]) -> some View {
        ForEach(changed) { field in
            view(field, field.text.now, isAltered: true, spoken: field.spokenChange)
        }
        if changed.isEmpty {
            Text("The words are the same, but the record no longer matched what you approved.")
                .foregroundStyle(Palette.ink)
        }
    }

    private func view(_ field: ComparedField, _ runs: [ComparedRun], isAltered: Bool, spoken: String? = nil) -> some View {
        AlteredFieldView(
            label: field.label,
            reading: AlteredReading(
                id: field.id, title: field.label, runs: WordComparison.written(runs), isAltered: isAltered),
            spoken: spoken, read: { reading = $0 })
    }

    /// A text that has no fields to show, as it is.
    @ViewBuilder
    private func raw(_ text: ActivityAltered.Payload, isAltered: Bool) -> some View {
        if text.payload.isEmpty {
            Text("Nothing").foregroundStyle(Palette.muted)
        } else {
            AlteredFieldView(
                label: nil,
                reading: AlteredReading(
                    id: "", title: isAltered ? "What it says now" : "What you approved",
                    runs: [ComparedRun(text: text.shown, isChanged: false)], isAltered: isAltered),
                read: { reading = $0 })
        }
        if text.cut {
            Text("Only its start is here.").font(.footnote).foregroundStyle(Palette.muted)
        }
    }
}

extension ActivityAltered.Payload {
    /// The text as it is put on screen.
    var shown: String { ApprovalText.visible(payload) }
}

/// A field, or a text with no fields, as it is put on screen: its start in the card and all of it when the
/// owner asks to read it.
struct AlteredReading: Identifiable {
    let id: String
    let title: String
    /// Written out already.
    let runs: [ComparedRun]
    let isAltered: Bool

    /// The text with its changed words marked.
    static func marked(_ runs: [ComparedRun], isAltered: Bool) -> AttributedString {
        var whole = AttributedString()
        for run in runs {
            var part = AttributedString(run.text)
            if run.isChanged {
                let fill: Color = isAltered ? Palette.stopped : Palette.well
                let ink: Color = isAltered ? Palette.background : Palette.ink
                part.inlinePresentationIntent = InlinePresentationIntent.stronglyEmphasized
                part.backgroundColor = fill
                part.foregroundColor = ink
            }
            whole.append(part)
        }
        return whole
    }
}

/// All of a long text, drawn a piece at a time as it scrolls.
private struct AlteredReader: View {
    let reading: AlteredReading
    let isDemo: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(WordComparison.pieces(reading.runs).enumerated()), id: \.offset) { _, piece in
                        Text(piece.isEmpty ? AttributedString(" ") : AlteredReading.marked(piece, isAltered: reading.isAltered))
                            .foregroundStyle(Palette.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(20)
            }
            .background(Palette.background)
            .demoMark(isDemo)
            .navigationTitle(reading.title)
            .navigationBarTitleDisplayMode(.inline)
            .solidBar()
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
    }
}

/// One of the two versions, in a box of its own. The altered one has a red edge.
private struct AlteredCard<Content: View>: View {
    let title: String
    let isAltered: Bool
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(isAltered ? Palette.stopped : Palette.secondary)
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 12) { content }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
                .overlay {
                    RoundedRectangle(cornerRadius: 12)
                        .strokeBorder(isAltered ? Palette.stopped : Palette.border, lineWidth: isAltered ? 1.5 : 1)
                }
        }
    }
}

/// A field with its changed words marked: by weight and a fill, and in words for VoiceOver.
private struct AlteredFieldView: View {
    /// Nil for a text that has no fields.
    let label: String?
    let reading: AlteredReading
    /// What changed, said before the text itself.
    var spoken: String?
    let read: (AlteredReading) -> Void

    var body: some View {
        let start = WordComparison.excerpt(reading.runs)
        let runs = start ?? reading.runs
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                if let label { Text(verbatim: label).font(.caption).foregroundStyle(Palette.muted) }
                if runs.isEmpty {
                    Text("None").foregroundStyle(Palette.muted)
                } else {
                    Text(AlteredReading.marked(runs, isAltered: reading.isAltered)).foregroundStyle(Palette.ink)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spokenLabel(runs))
            if start != nil {
                Button("Read all \(length) characters") { read(reading) }
                    .buttonStyle(.outline)
                    .accessibilityHint("Only a part of \(reading.title) is shown here")
            }
        }
    }

    private var length: Int { reading.runs.reduce(0) { $0 + $1.text.unicodeScalars.count } }

    private func spokenLabel(_ runs: [ComparedRun]) -> String {
        let text = runs.isEmpty ? "None" : runs.map(\.text).joined()
        if let spoken { return "\(spoken). It now says: \(text)" }
        return label.map { "\($0): \(text)" } ?? text
    }
}
