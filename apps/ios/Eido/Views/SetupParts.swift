import SwiftUI

/// The parts of a setup page that the keyboard can be in, or that something can be wrong with.
enum SetupPlace: Hashable {
    /// The page as a whole, above its fields.
    case page
    case address
    /// The one-time code, or the recovery key.
    case secret
}

/// What was typed or pasted, as eido takes it.
enum SetupText {
    /// The address alone: the Mac prints it with the page a browser opens, and it may be pasted whole.
    static func address(_ typed: String) -> String {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let page = "/enroll"
        return text.hasSuffix(page) ? String(text.dropLast(page.count)) : text
    }

    /// The code's letters and digits.
    static func plain(_ code: String) -> String { code.filter { $0.isLetter || $0.isNumber } }

    /// The code in the shape the Mac shows it, "ABCD-EFGH-JKMN-PQRS", also while it is typed.
    static func grouped(_ code: String) -> String {
        let signs = Array(plain(code).uppercased())
        return stride(from: 0, to: signs.count, by: 4)
            .map { String(signs[$0..<min($0 + 4, signs.count)]) }
            .joined(separator: "-")
    }
}

/// What went wrong at setup.
struct SetupTrouble: View {
    let text: String

    var body: some View {
        ProblemNote(text: text)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Problem: \(text)")
    }
}

/// A field with its name above it, and right under it what it takes or what went wrong with it. The
/// field itself stays empty: an example inside it is cut off in large text, where the words under it
/// go on to the next line.
struct SetupField<Input: View>: View {
    let title: String
    /// More about it, behind a mark.
    var tip: String?
    /// What there is to know about it while nothing is wrong.
    var note: String?
    let problem: String?
    @ViewBuilder let input: Input

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) {
                    // VoiceOver hears it from the field.
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink).accessibilityHidden(true)
                    if let tip { Tip(about: "About the \(title.lowercased())", text: tip) }
                }
                .frame(minHeight: 44)
                input
                    .accessibilityLabel(title)
                    .foregroundStyle(Palette.ink)
                    .autocorrectionDisabled()
                    .frame(minHeight: 48)
                    .padding(.horizontal, 14)
                    .background(Palette.control, in: RoundedRectangle(cornerRadius: 12))
                    .overlay {
                        RoundedRectangle(cornerRadius: 12)
                            .strokeBorder(problem == nil ? Palette.controlBorder : Palette.stopped)
                    }
            }
            if let problem {
                SetupTrouble(text: problem)
            } else if let note {
                Text(note).modifier(Aside())
            }
        }
        .contentShape(Rectangle())
    }
}

/// The address of the owner's Mac, asked for at setup and at recovery.
struct AddressField: View {
    @Binding var text: String
    let problem: String?
    let focus: FocusState<SetupPlace?>.Binding

    var body: some View {
        SetupField(
            title: "Address",
            tip: "The https address of eido on your Mac, port included. Your Mac shows it at the end of its setup, and you can paste it whole. This iPhone reaches it through Tailscale, so connect that first.",
            note: "Like your-mac.example.ts.net:8443.",
            problem: problem
        ) {
            TextField("Address", text: $text, prompt: Text(verbatim: ""))
            .textContentType(.URL)
            .keyboardType(.URL)
            .textInputAutocapitalization(.never)
            .submitLabel(.next)
            .focused(focus, equals: .address)
            .onSubmit { focus.wrappedValue = .secret }
        }
        .onTapGesture { focus.wrappedValue = .address }
        .id(SetupPlace.address)
    }
}

/// A button at the foot of a setup page. While one of them works, none can be pressed.
struct SetupButton: View {
    let title: String
    let isWorking: Bool
    var isMain = true
    var symbol: String? = Biometry.here.symbol
    let model: AppModel
    let action: () -> Void

    var body: some View {
        WorkButton(
            title: title, isWorking: isWorking, style: isMain ? .primaryWide : .outlineWide, symbol: symbol,
            action: action
        )
        // The turning mark, in the colour of the words beside it.
        .tint(isMain ? Palette.background : Palette.ink)
        .disabled(model.isBusy)
    }
}

/// The way out when the answer to a new key was lost: a login with it says whether the Mac took it.
struct SetupCheck: View {
    let model: AppModel
    @State private var isChecking = false

    static let unconfirmed =
        "It is not known yet whether this iPhone was set up. Check again when your Mac can be reached. You need no new code for that. If it still does not work, set it up with a new code from your Mac."
    static let notSetUp = "The answer was lost, and your Mac does not know this iPhone. It was not set up, so start again."

    var body: some View {
        SetupButton(title: "Check again with \(Biometry.here.name)", isWorking: isChecking, model: model) {
            Task {
                isChecking = true
                await model.checkSetup()
                isChecking = false
            }
        }
    }
}
