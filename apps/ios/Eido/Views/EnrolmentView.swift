import SwiftUI

struct EnrolmentView: View {
    let model: AppModel
    @State private var server = ""
    @State private var code = ""
    @FocusState private var focus: Field?

    private enum Field { case server, code }

    var body: some View {
        NavigationStack {
            Form {
                if let message = Self.lossMessage(model.loss) {
                    Section { Text(message).foregroundStyle(Palette.stopped) }
                        .accessibilityLabel("Enrolment problem: \(message)")
                }
                Section("Eido address") {
                    TextField("eido.tailnet-name.ts.net:8443", text: $server)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.next)
                        .focused($focus, equals: .server)
                        .onSubmit { focus = .code }
                }
                Section {
                    TextField("XXXX-XXXX-XXXX-XXXX", text: $code)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.body.monospaced())
                        .submitLabel(.go)
                        .focused($focus, equals: .code)
                        .onSubmit(enrol)
                } header: {
                    Text("One-time code from the Mac")
                } footer: {
                    Text("Expires 10 minutes after it is shown. Single use.")
                }
                if let message = Self.failureMessage(model.enrolmentFailure) {
                    Section {
                        Text(message).foregroundStyle(Palette.stopped)
                    }
                    .accessibilityLabel("Enrolment problem: \(message)")
                }
                if model.unsettled != nil { SetupCheck(model: model) }
                Section {
                    Button(action: enrol) {
                        HStack {
                            Text("Enrol with \(Biometry.here.name)")
                            if model.isBusy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(model.isBusy || server.isEmpty || code.isEmpty)
                }
                Section {
                    NavigationLink("Recover with your recovery key") { RecoveryView(model: model) }
                } footer: {
                    Text("For when no enrolled device can make a code.")
                }
                Section {
                    Button("Try the demo", action: model.openDemo)
                } footer: {
                    Text("Made-up data on this iPhone only. No Mac needed.")
                }
            }
            .navigationTitle("Set up this iPhone")
            .toolbar {
                if model.isReplacingKey {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Back", action: model.keepKey).disabled(model.isBusy)
                    }
                }
            }
            .onAppear { if server.isEmpty, let origin = model.origin { server = origin.string } }
            .onChange(of: model.enrolmentFailure) { _, failure in
                if let said = Self.failureMessage(failure) { AccessibilityNotification.Announcement(said).post() }
            }
        }
    }

    private func enrol() {
        focus = nil
        Task { await model.enrol(server: server, code: code) }
    }

    static func lossMessage(_ loss: EnrolmentLoss?) -> String? {
        switch loss {
        case nil: nil
        case .revoked: "This device was revoked. Re-enrol it from the Mac."
        case .keyLost:
            "\(Biometry.here.name) changed on this iPhone, so Eido's key no longer works. Re-enrol this device from the Mac."
        }
    }

    static func failureMessage(_ failure: EnrolmentFailure?) -> String? {
        switch failure {
        case nil: nil
        case .invalidServer: "That is not an Eido address. Use the https address from your tailnet, port included."
        case .invalidCode: "Enter the 16-character code from the Mac."
        case .codeRejected: "Code not accepted. That code has expired or was already used. Make a new one on the Mac."
        case .offline: "Can't reach Eido. Check that Tailscale is connected."
        case .secureEnclaveUnavailable:
            "This device cannot make a Secure Enclave key. Eido needs an iPhone with \(Biometry.here.name) and a passcode."
        case .cancelled: "\(Biometry.here.name) was cancelled. This device is not enrolled."
        case .biometryFailed: "\(Biometry.here.name) did not match. This device is not enrolled."
        case .unconfirmed: SetupCheck.unconfirmed
        case .notSetUp: SetupCheck.notSetUp
        case .failed: "Enrolment failed. Make a new code on the Mac and try again."
        }
    }
}

/// The way out when the answer to a new key was lost: a login with it says whether the Mac took it.
struct SetupCheck: View {
    let model: AppModel

    static let unconfirmed =
        "It is not known yet whether this iPhone was set up. Check again when your Mac can be reached. You need no new code for that. If it still does not work, set it up with a new code from your Mac."
    static let notSetUp = "The answer was lost, and your Mac does not know this iPhone. It was not set up, so start again."

    var body: some View {
        Section {
            Button {
                Task { await model.checkSetup() }
            } label: {
                HStack {
                    Text("Check again with \(Biometry.here.name)")
                    if model.isBusy { Spacer(); ProgressView() }
                }
            }
            .disabled(model.isBusy)
        }
    }
}
