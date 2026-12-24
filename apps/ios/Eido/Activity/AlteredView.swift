import SwiftUI

/// A change that was altered after the owner approved it: what they approved, what it said
/// afterwards with the changed words marked, and the way on. Nothing is signed here.
struct AlteredView: View {
    /// Nil when there is no copy that checks out. Then only what is certain is said.
    let copy: KeptCopy?
    let kind: String
    let isIdle: Bool
    let again: () -> Void
    let discard: (String) -> Void
    /// Long stretches that did not change are cut short until the owner asks for all of it.
    @State private var showsAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("It changed after you approved it")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let copy {
                approved(copy)
                altered(copy)
                if !showsAll, isCut(copy) {
                    Button("Show all of it") { showsAll = true }.buttonStyle(.quiet)
                }
            }
            Text(outcome).font(.subheadline).foregroundStyle(Palette.muted)
            if isIdle { choices }
        }
    }

    /// "To ada@example.com. Nothing was sent."
    private var outcome: String {
        let nothing = ActivityIssue.nothingHappened(kind)
        guard let copy, !copy.recipients.isEmpty else { return nothing }
        return "To \(copy.recipients.joined(separator: ", ")). \(nothing)"
    }

    private var choices: some View {
        ActivityChoices {
            Button("Discard") { discard(kind) }.buttonStyle(.outlineWide)
            if copy != nil {
                Button(ActivityWords.sends(kind) ? "Send what I approved" : "Do what I approved", action: again)
                    .buttonStyle(.primaryWide)
                    .accessibilityHint("Opens it for you to approve again")
            }
        }
    }

    private func approved(_ copy: KeptCopy) -> some View {
        AlteredCard(title: "You approved this", isAltered: false) {
            ForEach(copy.fields.filter { $0.isMain || $0.isChanged }) { field in
                AlteredFieldView(label: field.label, runs: cut(field.text.was), isAltered: false, spoken: nil)
            }
        }
    }

    private func altered(_ copy: KeptCopy) -> some View {
        AlteredCard(title: "Then it said this", isAltered: true) {
            let changed = copy.fields.filter(\.isChanged)
            if copy.current != nil {
                ForEach(changed) { field in
                    AlteredFieldView(
                        label: field.label, runs: cut(field.text.now), isAltered: true, spoken: field.spokenChange)
                }
                if changed.isEmpty {
                    Text("The words are the same, but the record no longer matched what you approved.")
                        .foregroundStyle(Palette.ink)
                }
            } else if let raw = copy.kept.current, !raw.isEmpty {
                Text(verbatim: raw).foregroundStyle(Palette.ink)
            } else {
                Text("This can't be read any more.").foregroundStyle(Palette.ink)
            }
        }
    }

    private func cut(_ runs: [ComparedRun]) -> [ComparedRun] { showsAll ? runs : WordComparison.abridged(runs) }

    private func isCut(_ copy: KeptCopy) -> Bool {
        copy.fields.contains { field in
            (field.isMain || field.isChanged) && WordComparison.abridged(field.text.was) != field.text.was
                || field.isChanged && WordComparison.abridged(field.text.now) != field.text.now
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
    let label: String
    let runs: [ComparedRun]
    let isAltered: Bool
    /// What changed, said before the text itself.
    let spoken: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(Palette.muted)
            if runs.isEmpty {
                Text("None").foregroundStyle(Palette.muted)
            } else {
                Text(marked).foregroundStyle(Palette.ink)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel)
    }

    private var spokenLabel: String {
        let text = runs.isEmpty ? "None" : runs.map(\.text).joined()
        guard let spoken else { return "\(label): \(text)" }
        return "\(spoken). It now says: \(text)"
    }

    private var marked: AttributedString {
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
