import SwiftUI

/// The text as it flows on the screen: stand-ins over what is hidden, and every other word a tap
/// away from it. Drawn in parts, and a part is drawn again only when something in it changed.
///
/// VoiceOver reads each part as the clean text it is; the list under it has a switch for every
/// detail, and a field takes any other word.
struct CleanFlow: View {
    let model: CleanModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let pieces = model.pieces
        let letters = model.found?.letters ?? ""
        let details = model.found?.details ?? []
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(model.chunks, id: \.lowerBound) { chunk in
                CleanFlowPart(
                    pieces: CleanText.pieces(pieces, in: chunk), source: model.source, details: details, letters: letters
                )
                .equatable()
            }
        }
        // The addresses in the text name places in it and nothing else, so none is ever opened.
        .environment(\.openURL, OpenURLAction { address in
            model.tapped(address)
            return .handled
        })
        .tint(Palette.ink)
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: pieces)
    }
}

private struct CleanFlowPart: View, Equatable {
    let pieces: [CleanPiece]
    let source: CleanSource
    let details: [CleanDetail]
    let letters: String

    nonisolated static func == (first: CleanFlowPart, second: CleanFlowPart) -> Bool {
        first.pieces == second.pieces && first.letters == second.letters && first.details == second.details
            && first.source == second.source
    }

    var body: some View {
        Text(drawn)
            .font(.body)
            .lineSpacing(6)
            .foregroundStyle(Palette.ink)
            .contentTransition(.opacity)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(verbatim: CleanText.joined(pieces, of: source, letters: letters)))
    }

    private var drawn: AttributedString {
        var text = AttributedString()
        let runs = CleanText.runs(pieces, of: source, details: details, letters: letters)
        for (index, run) in runs.enumerated() {
            // The next part starts on a line of its own, so the line end between them is not drawn.
            let isLineEnd = index == runs.count - 1 && run.text.hasSuffix("\n")
            var part = AttributedString(isLineEnd ? String(run.text.dropLast()) : run.text)
            part.link = CleanText.address(of: run.kind)
            part.foregroundColor = Palette.ink
            switch run.kind {
            case .plain, .word:
                break
            case .shown:
                part.underlineStyle = Text.LineStyle(pattern: .dot, color: Palette.muted)
            case .standIn:
                part.font = Font.body.weight(.semibold)
                part.backgroundColor = Palette.well
            }
            text.append(part)
        }
        return text
    }
}

/// The dial: one slider from "Hide less" to "Hide more", and what it hides in words.
struct CleanDial: View {
    @Bindable var model: CleanModel
    let hidden: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var stop: Binding<Double> {
        Binding(get: { (model.dial / 100).rounded() }, set: { model.setStop(Int($0.rounded())) })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: CleanText.count(hidden))
                    .font(.headline)
                    .monospacedDigit()
                    .foregroundStyle(Palette.ink)
                Text(verbatim: CleanText.hidden(at: model.dial)).font(.subheadline).foregroundStyle(Palette.muted)
            }
            .accessibilityElement(children: .combine)
            Slider(value: $model.dial, in: 0...CleanModel.dialEnd) {
                Text("How much to hide")
            } onEditingChanged: { isMoving in
                if !isMoving { withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { model.settle() } }
            }
            .tint(Palette.ink)
            .frame(minHeight: 44)
            .accessibilityRepresentation {
                Slider(value: stop, in: 0...6, step: 1) { Text("How much to hide") }
                    .accessibilityValue(
                        Text(verbatim: "\(CleanText.hidden(at: model.dial)). \(CleanText.count(hidden))"))
            }
            HStack {
                end("Hide less", stop: 0)
                Spacer(minLength: 8)
                end("Hide more", stop: 6)
            }
        }
        // One small tick for each detail that goes or comes back.
        .sensoryFeedback(.selection, trigger: hidden)
    }

    private func end(_ title: String, stop: Int) -> some View {
        Button {
            withAnimation(reduceMotion ? nil : .snappy) { model.setStop(stop) }
        } label: {
            Text(verbatim: title)
                .font(.subheadline)
                .foregroundStyle(Palette.muted)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The dial says the same to VoiceOver.
        .accessibilityHidden(true)
    }
}

/// Every detail with a switch: first what is hidden and what stands for it, then the rest.
struct CleanShelf: View {
    let model: CleanModel
    let pieces: [CleanPiece]
    @State private var showsAll = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let few = 6

    /// The details whose stand-ins are in the text.
    private var standIns: [CleanDetail] { CleanText.standIns(in: pieces) }

    /// What went last stands first, so what the dial just took is what shows.
    private var hidden: [CleanDetail] { standIns.sorted { ($0.at, $0.n) > ($1.at, $1.n) } }

    private var others: [CleanDetail] {
        let shown = Set(standIns.map(\.id))
        return (model.found?.details ?? []).filter { !shown.contains($0.id) }
    }

    private var popping: AnyTransition {
        reduceMotion ? AnyTransition.identity : AnyTransition.opacity.combined(with: .scale(scale: 0.94))
    }

    var body: some View {
        let first = showsAll ? hidden : Array(hidden.prefix(Self.few))
        let rest = showsAll ? others : []
        let left = hidden.count + others.count - first.count - rest.count
        VStack(alignment: .leading, spacing: 4) {
            PartTitle(text: standIns.isEmpty ? "Nothing is hidden" : "Not in the clean text")
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(first + rest) { detail in
                    CleanDetailRow(
                        detail: detail, letters: model.found?.letters ?? "", isHidden: model.isHidden(detail),
                        standing: CleanText.standing(of: detail, in: pieces),
                        toggle: { model.toggle(detail) }
                    )
                    .transition(popping)
                }
            }
            if left > 0 || showsAll {
                Button(showsAll ? "Show fewer" : "Show every detail (\(left) more)") { showsAll.toggle() }
                    .buttonStyle(.quiet)
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: standIns.map(\.id))
    }
}

private struct CleanDetailRow: View {
    let detail: CleanDetail
    let letters: String
    let isHidden: Bool
    let standing: CleanText.Standing
    let toggle: () -> Void

    private var value: String { ApprovalText.line(detail.value) }

    private var state: String {
        switch standing {
        case .standIn: CleanText.standIn(detail, letters: letters)
        case .inHiddenSentence: "Inside a hidden sentence"
        case .shown: "In the clean text"
        }
    }

    var body: some View {
        if detail.isSecret {
            VStack(alignment: .leading, spacing: 2) {
                Text("A password or code").foregroundStyle(Palette.ink)
                Text("Always hidden and never saved").font(.subheadline).foregroundStyle(Palette.muted)
            }
            .frame(minHeight: 52, alignment: .leading)
            .accessibilityElement(children: .combine)
        } else {
            Toggle(isOn: Binding(get: { isHidden }, set: { _ in toggle() })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: value).foregroundStyle(Palette.ink)
                    Text(verbatim: state)
                        .font(.subheadline)
                        .foregroundStyle(Palette.muted)
                }
            }
            .tint(Palette.line)
            .padding(.vertical, 6)
            .frame(minHeight: 52)
            .accessibilityLabel(Text(verbatim: "Hide \(value)"))
            .accessibilityValue(Text(verbatim: "\(isHidden ? "On" : "Off"), \(state)"))
        }
    }
}
