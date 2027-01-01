import SwiftUI

/// What a person presses, or does on the Mac, for one step or one fix. The label and everything in it
/// are the Mac's own words.
struct SetupActionView: View {
    let action: SetupAction
    let session: Session
    /// The feature the step or the problem belongs to.
    let feature: String
    var isPrimary = true
    /// Runs once the Mac took something, to look again. A part of eido may start again for it.
    let taken: () -> Void
    @Environment(\.openURL) private var openURL

    private var style: EidoButtonStyle { isPrimary ? .primary : .outline }

    var body: some View {
        switch action {
        case .open(let label, let thing, let params):
            if let card = SetupActionWords.card(thing, params, of: feature) {
                Button(label) { session.chat.show(card) }.buttonStyle(style)
            } else {
                DoneOnMac(label: label, text: SetupActionWords.onMac)
            }
        case .terminal(let label, let command): TerminalCommand(label: label, command: command)
        case .mac(let label, let pane, let place):
            DoneOnMac(label: label, text: SetupActionWords.path(to: pane), place: SetupActionWords.row(place, in: pane))
        case .link(let label, let address): link(label, address)
        case .setting(let label, let fields):
            if fields.contains(where: \.isSecret) {
                DoneOnMac(label: label, text: "This is a secret, so it is typed on your Mac. \(SetupActionWords.onMac)")
            } else {
                SettingForm(label: label, fields: fields, session: session, style: style, saved: taken)
            }
        case .repair(let label, let name):
            RepairButton(label: label, name: name, session: session, style: style, asked: taken)
        case .other(let label): DoneOnMac(label: label, text: SetupActionWords.onMac)
        }
    }

    @ViewBuilder
    private func link(_ label: String, _ address: String) -> some View {
        if let page = SetupActionWords.page(address), session.isDemo {
            DoneOnMac(
                label: label, text: "With your own eido this opens \(page.host() ?? address) in the browser. The demo opens nothing.")
        } else if let page = SetupActionWords.page(address) {
            VStack(alignment: .leading, spacing: 8) {
                Button(label, systemImage: "arrow.up.right") { openURL(page) }
                    .buttonStyle(style)
                    .accessibilityHint("Opens in your browser")
                Text("Anything it has you install goes on your Mac.").modifier(Aside())
            }
        } else {
            DoneOnMac(label: label, text: "Open this address on your Mac.", place: address)
        }
    }
}

/// A step only the Mac can do: what it is, where, and the row to look for.
private struct DoneOnMac: View {
    let label: String
    let text: String
    var place: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: label).font(.body.weight(.medium)).foregroundStyle(Palette.ink)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: text).font(.subheadline).foregroundStyle(Palette.muted)
                if let place { Text(verbatim: place).foregroundStyle(Palette.ink) }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
        }
        .accessibilityElement(children: .combine)
    }
}

/// Something eido puts right by itself, safe to ask for twice, behind Face ID.
private struct RepairButton: View {
    let label: String
    let name: String
    let session: Session
    let style: EidoButtonStyle
    let asked: () -> Void
    @State private var isAsking = false
    @State private var answer: ActAnswer?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkButton(title: label, isWorking: isAsking, style: style, symbol: Biometry.here.symbol) {
                Task { await ask() }
            }
            .disabled(isAsking)
            if answer == .taken { Text("Your Mac is on it.").modifier(Aside()) }
            if let problem = answer?.problem { ProblemNote(text: problem) }
        }
    }

    private func ask() async {
        guard !isAsking else { return }
        isAsking = true
        let came = await GateActs(session).repair(name, reason: label)
        answer = came
        isAsking = false
        if came == .taken { asked() }
    }
}

/// The settings eido writes itself, behind Face ID. A fixed value asks nothing: the button is then the
/// whole form.
private struct SettingForm: View {
    let label: String
    let fields: [SetupAction.Field]
    let session: Session
    let style: EidoButtonStyle
    let saved: () -> Void
    @State private var typed: [String: String] = [:]
    @State private var problems: [String: String] = [:]
    @State private var isSaving = false
    @State private var answer: ActAnswer?
    @FocusState private var focused: String?

    private var asked: [SetupAction.Field] { fields.filter { $0.value == nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(asked) { field in input(field) }
            WorkButton(title: label, isWorking: isSaving, style: style, symbol: Biometry.here.symbol) {
                Task { await save() }
            }
                .disabled(isSaving)
            if answer == .taken { Text("Saved on your Mac. What reads it starts again by itself.").modifier(Aside()) }
            if problems.isEmpty, let problem = answer?.problem { ProblemNote(text: problem) }
        }
    }

    private func input(_ field: SetupAction.Field) -> some View {
        let name = field.ask ?? label
        return VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: name).font(.subheadline).foregroundStyle(Palette.ink).accessibilityHidden(true)
            TextField(SetupActionWords.typedHint(field.hint), text: text(field.key))
                .keyboardType(SetupActionWords.isEmail(field) ? .emailAddress : .default)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focused, equals: field.key)
                .submitLabel(.done)
                .padding(12)
                .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
                .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.controlBorder) }
                .disabled(isSaving)
                .accessibilityLabel(name)
            if let problem = problems[field.key] {
                Text(verbatim: problem).font(.subheadline).foregroundStyle(Palette.stopped)
            }
        }
    }

    private func text(_ key: String) -> Binding<String> {
        Binding(get: { typed[key] ?? "" }, set: { typed[key] = $0 })
    }

    private func save() async {
        guard !isSaving else { return }
        answer = nil
        problems = SetupActionWords.problems(fields, typed: typed)
        guard problems.isEmpty else {
            focused = asked.first { problems[$0.key] != nil }?.key
            return
        }
        focused = nil
        isSaving = true
        let came = await GateActs(session).save(SetupActionWords.settings(fields, typed: typed), reason: label)
        isSaving = false
        answer = came
        if case .refused(let reason) = came { problems = SetupActionWords.refused(asked, reason) ?? [:] }
        if came == .taken { saved() }
    }
}
