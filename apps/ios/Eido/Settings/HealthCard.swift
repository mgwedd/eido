import SwiftUI

/// Whether eido is well: what runs on the Mac, each problem with its fix, the last backup and the
/// check of the record. Read only.
struct HealthCard: View {
    let session: Session
    @State private var loader: Loader<HealthReport>

    init(session: Session) {
        self.session = session
        let gate = session.gate
        _loader = State(initialValue: session.loader { try await HealthReport.read(gate) })
    }

    var body: some View {
        Loaded(loader: loader) { report in
            VStack(alignment: .leading, spacing: 18) {
                if !report.problems.isEmpty { lines(report.problems) }
                lines(report.parts)
                lines([report.backup, report.record])
                if let passed = report.passed, passed > 0 {
                    Text(verbatim: "\(passed) other \(passed == 1 ? "check" : "checks") passed").modifier(Aside())
                }
                again
            }
        }
        .reads(loader, in: session)
        .thingTitle(loader.value?.title)
    }

    private var again: some View {
        WorkButton(title: "Check now", isWorking: loader.isLoading, style: .outline) {
            Task { await loader.refresh() }
        }
        .disabled(loader.isLoading)
    }

    private func lines(_ lines: [HealthLine]) -> some View {
        ThingRows { ForEach(lines) { HealthRow(line: $0) } }
    }
}

private struct HealthRow: View {
    let line: HealthLine

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            StateDot(state: line.state)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: line.title).foregroundStyle(Palette.ink)
                if let detail = line.detail {
                    Text(verbatim: detail)
                        .font(.subheadline)
                        .foregroundStyle(line.state == .done ? Palette.muted : line.state.color)
                }
                if let fix = line.fix { Text(verbatim: fix).font(.subheadline).foregroundStyle(Palette.ink) }
                if let command = line.command {
                    Text(verbatim: command).font(.footnote.monospaced()).foregroundStyle(Palette.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 10)
        .frame(minHeight: 52)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([spoken, line.title, line.detail, line.fix, line.command].compactMap { $0 }.joined(separator: ", "))
    }

    private var spoken: String {
        switch line.state {
        case .done: "Fine"
        case .waiting: "Needs a look"
        case .stopped: "Problem"
        }
    }
}
