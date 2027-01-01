import SwiftUI

/// The way in for an iPhone that is not set up: what eido is, then setup with the Mac, the demo or
/// recovery.
struct EnrolmentView: View {
    enum Step: Hashable { case setup, recovery }

    let model: AppModel
    @State private var path: [Step]

    init(model: AppModel) {
        self.model = model
        _path = State(initialValue: Self.opening(model))
    }

    var body: some View {
        NavigationStack(path: $path) {
            WelcomeView(model: model) { path = [$0] }
                .navigationDestination(for: Step.self) { step in
                    switch step {
                    case .setup: SetupForm(model: model) { path.append(.recovery) }
                    case .recovery: RecoveryView(model: model)
                    }
                }
        }
        // The answer can come after the owner went back to the first screen.
        .onChange(of: model.enrolmentFailure) { _, failure in
            if failure != nil, path.isEmpty { path = [.setup] }
            if let said = Self.failureMessage(failure) { AccessibilityNotification.Announcement(said).post() }
        }
    }

    /// Whoever was here before lands on the form, which says what happened or what is left to do.
    static func opening(_ model: AppModel) -> [Step] {
        let hasNews = model.loss != nil || model.enrolmentFailure != nil
        return hasNews || model.unsettled != nil || model.isReplacingKey ? [.setup] : []
    }

    static func lossMessage(_ loss: EnrolmentLoss?) -> String? {
        switch loss {
        case nil: nil
        case .revoked: "This iPhone was removed from eido. Set it up again with a new code from your Mac."
        case .keyLost:
            "\(Biometry.here.name) changed on this iPhone, so its key for eido no longer works. Set it up again with a new code from your Mac."
        }
    }

    static func failureMessage(_ failure: EnrolmentFailure?) -> String? {
        switch failure {
        case nil: nil
        case .invalidServer: "That is not an eido address. Use the https address your Mac shows, port included."
        case .invalidCode: "Enter the 16-character code from your Mac."
        case .codeRejected:
            "Code not accepted. It may be mistyped, used already or expired. Check it, or make a new one on your Mac."
        case .offline: "Can't reach eido. Check that Tailscale is connected."
        case .secureEnclaveUnavailable:
            "This device can't make a Secure Enclave key. eido needs an iPhone with \(Biometry.here.name) and a passcode."
        case .cancelled: "\(Biometry.here.name) was cancelled. This iPhone is not set up."
        case .biometryFailed: "\(Biometry.here.name) did not match. This iPhone is not set up."
        case .unconfirmed: SetupCheck.unconfirmed
        case .notSetUp: SetupCheck.notSetUp
        case .failed: "Setup failed. Make a new code on your Mac and try again."
        }
    }

    /// Where on the form a failure is said: beside what caused it.
    static func place(of failure: EnrolmentFailure) -> SetupPlace {
        switch failure {
        case .invalidServer, .offline: .address
        case .invalidCode, .codeRejected: .secret
        case .secureEnclaveUnavailable, .cancelled, .biometryFailed, .unconfirmed, .notSetUp, .failed: .page
        }
    }
}

/// Setup with the address and the one-time code from the Mac.
private struct SetupForm: View {
    let model: AppModel
    let recover: () -> Void
    @State private var server = ""
    @State private var code = ""
    @State private var isSettingUp = false
    @FocusState private var focus: SetupPlace?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { proxy in
            FootedPage {
                VStack(alignment: .leading, spacing: 16) {
                    about.id(SetupPlace.page)
                    AddressField(text: $server, problem: problem(at: .address), focus: $focus)
                    codeField
                    // The others passed the way to recovery on the first screen.
                    if model.loss != nil || model.isReplacingKey {
                        Button("Can't get a code? Use your recovery key", action: recover)
                            .buttonStyle(.quiet)
                            .padding(.leading, -10)
                    }
                }
            } foot: {
                if model.unsettled != nil { SetupCheck(model: model) }
                SetupButton(
                    title: "Set up with \(Biometry.here.name)", isWorking: isSettingUp, isMain: model.unsettled == nil, model: model,
                    action: setUp)
            }
            .onChange(of: model.enrolmentFailure) { _, failure in
                guard let failure else { return }
                withAnimation(Motion.settle(reduceMotion)) {
                    proxy.scrollTo(EnrolmentView.place(of: failure), anchor: .center)
                }
            }
        }
        .navigationTitle("Set up this iPhone")
        .navigationBarTitleDisplayMode(.inline)
        .solidBar()
        // A key being replaced goes back to the lock screen it came from.
        .navigationBarBackButtonHidden(model.isReplacingKey)
        .toolbar {
            if model.isReplacingKey {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Back", action: model.keepKey).disabled(model.isBusy)
                }
            }
        }
        .onAppear { if server.isEmpty, let origin = model.origin { server = origin.string } }
    }

    private var about: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let message = EnrolmentView.lossMessage(model.loss) { SetupTrouble(text: message) }
            if let message = problem(at: .page) { SetupTrouble(text: message) }
            if model.isReplacingKey {
                Text("The new key replaces the one on this iPhone.").foregroundStyle(Palette.secondary)
            } else if model.loss == nil, model.unsettled == nil {
                Text("First set up eido on your Mac. At the end it shows an address and a code for this iPhone.")
                    .foregroundStyle(Palette.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var codeField: some View {
        SetupField(
            title: "One-time code",
            tip: "For a new code, open Passkeys and devices in eido on a device that is set up. Without one, run pnpm stack:gate enrol-code in Terminal, in eido's folder on your Mac.",
            note: "16 letters and digits. It works once, for 10 minutes after your Mac shows it.",
            problem: problem(at: .secret)
        ) {
            TextField("One-time code", text: $code, prompt: Text(verbatim: ""))
            .keyboardType(.asciiCapable)
            .textInputAutocapitalization(.characters)
            .font(.body.monospaced())
            .submitLabel(.go)
            .focused($focus, equals: .secret)
            .onSubmit(setUp)
            .onChange(of: code) { _, typed in code = SetupText.grouped(typed) }
        }
        .onTapGesture { focus = .secret }
        .id(SetupPlace.secret)
    }

    private func problem(at place: SetupPlace) -> String? {
        if let failure = model.enrolmentFailure, EnrolmentView.place(of: failure) == place {
            return EnrolmentView.failureMessage(failure)
        }
        // Still so while it is being checked, and beside a mistyped code.
        return place == .page && model.unsettled != nil ? SetupCheck.unconfirmed : nil
    }

    private func setUp() {
        guard !model.isBusy else { return }
        focus = nil
        Task {
            isSettingUp = true
            await model.enrol(server: SetupText.address(server), code: SetupText.plain(code))
            isSettingUp = false
        }
    }
}
