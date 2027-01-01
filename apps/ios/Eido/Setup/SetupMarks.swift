import Observation
import SwiftUI

/// Where one step, feature or part stands, by the one rule of the look, with the two marks that only
/// these cards need: at work, and not in use.
enum SetupMark: Equatable, Sendable {
    case so, busy, waits, stopped, off

    init(_ level: SetupProblem.Level) {
        switch level {
        case .stop: self = .stopped
        case .warn: self = .waits
        case .note, .ok: self = .so
        case .off: self = .off
        }
    }
}

struct MarkDot: View {
    let mark: SetupMark
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 13

    var body: some View {
        switch mark {
        case .so: StateDot(state: .done)
        case .waits: StateDot(state: .waiting)
        case .stopped: StateDot(state: .stopped)
        case .busy: ProgressView().controlSize(.small).accessibilityHidden(true)
        case .off:
            Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: size, height: size).accessibilityHidden(true)
        }
    }
}

/// A line in pieces, one for each step: solid where it is done or at work, dashed where the
/// person is now.
struct StepsLine: View {
    let marks: [SetupMark]
    /// "Step 2 of 4".
    let spoken: String

    var body: some View {
        HStack(spacing: 6) {
            ForEach(Array(marks.enumerated()), id: \.offset) { _, mark in piece(mark) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
    }

    @ViewBuilder
    private func piece(_ mark: SetupMark) -> some View {
        switch mark {
        case .so, .busy: FlowLine(state: .done, axis: .horizontal)
        case .waits: FlowLine(state: .waiting, axis: .horizontal)
        case .stopped: FlowLine(state: .stopped, axis: .horizontal)
        case .off: Rectangle().fill(Palette.border).frame(height: 2).accessibilityHidden(true)
        }
    }
}

/// The one sentence a card is about, with its mark.
struct MarkedLine: View {
    let mark: SetupMark
    let text: String
    var detail: String?
    var isHeadline = true

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            MarkDot(mark: mark)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: text)
                    .font(isHeadline ? .headline : .body)
                    .foregroundStyle(mark == .stopped ? Palette.stopped : Palette.ink)
                if let detail { Text(verbatim: detail).foregroundStyle(Palette.secondary) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

/// What someone has to know before they press the button under it.
struct BeforeYouPress: View {
    let lines: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(verbatim: line).foregroundStyle(Palette.ink)
            }
        }
        .padding(.leading, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2) }
    }
}

/// What not everyone needs to see, one tap away.
struct Folded<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        DisclosureGroup {
            content.frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text(verbatim: title).foregroundStyle(Palette.muted).leadingLines().frame(minHeight: 44)
        }
        .tint(Palette.muted)
        .multilineTextAlignment(.leading)
    }
}

/// One command for Terminal on the Mac, whole, with a copy one tap away. It holds no secret, so it is
/// copied the ordinary way, which lets a Mac that shares its clipboard take it over.
struct TerminalCommand: View {
    /// What the command does, when nothing around it says so.
    var label: String?
    let command: String
    @State private var mark = CopyMark()

    var body: some View {
        let isCopied = mark.isOn(command)
        VStack(alignment: .leading, spacing: 8) {
            if let label { Text(verbatim: label).font(.body.weight(.medium)).foregroundStyle(Palette.ink) }
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: Self.place(of: command)).font(.footnote).foregroundStyle(Palette.muted)
                Text(verbatim: command)
                    .font(.callout.monospaced())
                    .foregroundStyle(Palette.ink)
                    .textSelection(.enabled)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
            Button(isCopied ? "Copied" : "Copy", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                SystemPasteboard().put(command, isPrivate: false)
                mark.copied(command)
            }
            .buttonStyle(.outline)
            .accessibilityLabel(isCopied ? "Copied" : "Copy the command")
            if isCopied { Text("If your Mac shares its clipboard with this iPhone, paste it there.").modifier(Aside()) }
        }
    }

    /// eido's own commands only work from the folder it was put in.
    nonisolated static func place(of command: String) -> String {
        command.contains("pnpm ") ? "In Terminal on your Mac, in eido's folder" : "In Terminal on your Mac"
    }
}

/// The part that keeps eido running does not answer, so it can't say itself what to do.
struct LookInTerminal: View {
    var body: some View { TerminalCommand(label: "Find out why, on your Mac", command: "pnpm stack:doctor") }
}

/// How long to wait before reading again.
enum Pace {
    /// A little longer after each read, 20 seconds at most, and no more after about ten minutes: a card
    /// left open in the chat does not ask the Mac for ever.
    static func gentle(_ tries: Int) -> Duration? {
        tries < 40 ? .seconds(min(20, 4 * pow(1.25, Double(tries)))) : nil
    }

    /// While an update runs: soon at first, then every 10 seconds for as long as the card is open.
    static func following(_ tries: Int) -> Duration { .seconds(min(10, 2 * pow(1.2, Double(tries)))) }
}

/// Reads until `wait`, asked after each read, says that there is nothing to wait for.
@MainActor
func readAgain(_ read: @MainActor () async -> Void, wait: @MainActor (_ tries: Int) -> Duration?) async {
    var tries = 0
    while !Task.isCancelled {
        await read()
        guard !Task.isCancelled, let pause = wait(tries) else { return }
        tries += 1
        try? await Task.sleep(for: pause)
    }
}

/// The owner asked for something that starts a part of eido again, so a short silence is expected.
@MainActor
@Observable
final class RestartWait {
    private(set) var note: String?
    private var over: Task<Void, Never>?

    func begin(for time: Duration = .seconds(120)) {
        over?.cancel()
        note = "eido is starting a part of itself again. This comes back by itself."
        over = Task { [weak self] in
            try? await Task.sleep(for: time)
            guard !Task.isCancelled else { return }
            self?.note = nil
        }
    }
}
