import SwiftUI

/// A change that was altered before it could run: what the owner approved, what it said afterwards
/// with the changed words marked, and the way on. Nothing is signed here.
struct AlteredView: View {
    /// Nil when it could not be read. Then only what is certain is said.
    let copy: AlteredCopy?
    let kind: String
    let isIdle: Bool
    let again: (AlteredCopy) -> Void
    let discard: (String) -> Void
    /// Long stretches that did not change are cut short until the owner asks for all of it.
    @State private var showsAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(copy?.headline ?? "It changed after you approved it")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let copy {
                approved(copy)
                if !copy.isIntact { altered(copy) }
                if !showsAll, isCut(copy) {
                    Button("Show all of it") { showsAll = true }.buttonStyle(.quiet)
                }
            }
            Text(copy?.outcome ?? ActivityIssue.nothingHappened(kind)).font(.subheadline).foregroundStyle(Palette.muted)
            if isIdle, copy?.isSettled != true { choices }
        }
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
                            AlteredFieldView(label: field.label, runs: cut(field.text.was), isAltered: false, spoken: nil)
                        }
                    } else {
                        raw(text)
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
                raw(copy.altered.became)
            } else if copy.approved == nil {
                ForEach(copy.fields) { field in
                    AlteredFieldView(label: field.label, runs: cut(field.text.now), isAltered: true, spoken: nil)
                }
            } else {
                changes(copy.fields.filter(\.isChanged))
            }
        }
    }

    @ViewBuilder
    private func changes(_ changed: [ComparedField]) -> some View {
        ForEach(changed) { field in
            AlteredFieldView(
                label: field.label, runs: cut(field.text.now), isAltered: true, spoken: field.spokenChange)
        }
        if changed.isEmpty {
            Text("The words are the same, but the record no longer matched what you approved.")
                .foregroundStyle(Palette.ink)
        }
    }

    /// A text that has no fields to show, as it is.
    @ViewBuilder
    private func raw(_ text: ActivityAltered.Payload) -> some View {
        if text.payload.isEmpty {
            Text("Nothing").foregroundStyle(Palette.muted)
        } else {
            Text(verbatim: showsAll ? text.shown : text.shownStart ?? text.shown).foregroundStyle(Palette.ink)
        }
        if text.cut {
            Text("Only its start is here.").font(.footnote).foregroundStyle(Palette.muted)
        }
    }

    private func cut(_ runs: [ComparedRun]) -> [ComparedRun] { showsAll ? runs : WordComparison.abridged(runs) }

    private func isCut(_ copy: AlteredCopy) -> Bool {
        if copy.approved == nil, copy.altered.approved?.shownStart != nil { return true }
        if copy.current == nil, copy.altered.became.shownStart != nil { return true }
        return copy.fields.contains { field in
            (field.isMain || field.isChanged) && WordComparison.abridged(field.text.was) != field.text.was
                || field.isChanged && WordComparison.abridged(field.text.now) != field.text.now
        }
    }
}

extension ActivityAltered.Payload {
    /// The text as it is put on screen.
    var shown: String { ApprovalText.visible(payload) }

    /// How much of a text with no fields shows at first. Nil when that is all of it.
    var shownStart: String? {
        let most = 1_500
        let shown = shown
        return shown.count > most ? "\(shown.prefix(most)) \u{2026}" : nil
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
        let text = runs.isEmpty ? "None" : runs.map(\.shown).joined()
        guard let spoken else { return "\(label): \(text)" }
        return "\(spoken). It now says: \(text)"
    }

    private var marked: AttributedString {
        var whole = AttributedString()
        for run in runs {
            var part = AttributedString(run.shown)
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
