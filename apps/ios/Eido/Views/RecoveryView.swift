import SwiftUI

/// Recovery with the owner's recovery key, reached from the enrolment screen. Starting it opens
/// a 24-hour delay on the gate; after that, this iPhone enrols a new Secure Enclave key. Cancelling
/// is done from another enrolled device or the web Admin page.
struct RecoveryView: View {
    let model: AppModel
    @State private var server = ""
    @State private var recoveryKey = ""
    @FocusState private var focus: Field?
    @Environment(\.scenePhase) private var scenePhase

    private enum Field { case server, key }

    var body: some View {
        Form {
            Section("Eido address") {
                TextField("eido.tailnet-name.ts.net:8443", text: $server)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focus, equals: .server)
                    .onSubmit { focus = .key }
                    .disabled(model.recoveryWindow != nil)
            }
            Section {
                SecureField("XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX", text: $recoveryKey)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .font(.body.monospaced())
                    .submitLabel(.go)
                    .focused($focus, equals: .key)
            } header: {
                Text("Recovery key")
            }
            if let window = model.recoveryWindow {
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    pending(window, stage: window.stage(at: context.date))
                }
            } else {
                Section {
                    Button(action: start) {
                        HStack {
                            Text("Start recovery")
                            if model.isBusy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(model.isBusy || server.isEmpty || recoveryKey.isEmpty)
                } footer: {
                    Text("Recovery waits 24 hours before this iPhone can finish it. Your other devices are alerted.")
                }
            }
            if let message = Self.message(model.recoveryNotice) {
                Section { Text(message).foregroundStyle(Palette.stopped) }
                    .accessibilityLabel("Recovery problem: \(message)")
            }
            if model.unsettled == .recovery { SetupCheck(model: model) }
        }
        .navigationTitle("Recover")
        .onAppear { if server.isEmpty, let origin = model.recoveryOrigin ?? model.origin { server = origin.string } }
        .onChange(of: model.recoveryNotice) { _, notice in
            if let said = Self.message(notice) { AccessibilityNotification.Announcement(said).post() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await model.refreshRecovery() } }
        }
    }

    @ViewBuilder
    private func pending(_ window: RecoveryWindow, stage: RecoveryWindow.Stage) -> some View {
        Section {
            LabeledContent("Started", value: window.startedAt.formatted(date: .abbreviated, time: .shortened))
            LabeledContent("Ready from", value: window.maturesAt.formatted(date: .abbreviated, time: .shortened))
            LabeledContent("Ends", value: window.expiresAt.formatted(date: .abbreviated, time: .shortened))
        } header: {
            Text("Recovery pending")
        } footer: {
            Text("To cancel, use another enrolled device or the web Admin page.")
        }
        Section {
            Button(action: complete) {
                HStack {
                    Text("Complete recovery with \(Biometry.here.name)")
                    if model.isBusy { Spacer(); ProgressView() }
                }
            }
            .disabled(model.isBusy || stage != .ready || recoveryKey.isEmpty)
            Button("Check status") { Task { await model.refreshRecovery() } }
                .disabled(model.isBusy)
        } footer: {
            Text(Self.stageMessage(stage))
        }
    }

    private func start() {
        focus = nil
        Task { await model.startRecovery(server: server, recoveryKey: recoveryKey) }
    }

    private func complete() {
        focus = nil
        Task { await model.completeRecovery(recoveryKey: recoveryKey) }
    }

    static func stageMessage(_ stage: RecoveryWindow.Stage) -> String {
        switch stage {
        case .waiting: "Complete recovery opens when the 24-hour delay ends."
        case .ready: "The delay is over. Completing makes a new key on this iPhone and shows a new recovery key."
        case .expired: "This recovery lapsed. Start again with your recovery key."
        }
    }

    static func message(_ notice: RecoveryNotice?) -> String? {
        switch notice {
        case nil: nil
        case .invalidServer: "That is not an Eido address. Use the https address from your tailnet, port included."
        case .invalidKey: "Enter the recovery key you stored when Eido was first set up."
        case .refused:
            "Recovery refused. The key may be wrong or already replaced, or the recovery is not ready or has lapsed."
        case .ended: "This recovery is no longer pending. It was cancelled from another device, or it lapsed."
        case .notReady: "The 24-hour delay has not ended, or this recovery has lapsed."
        case .offline: "Can't reach Eido. Check that Tailscale is connected."
        case .secureEnclaveUnavailable:
            "This device cannot make a Secure Enclave key. Eido needs an iPhone with \(Biometry.here.name) and a passcode."
        case .cancelled: "\(Biometry.here.name) was cancelled. Recovery is still pending."
        case .biometryFailed: "\(Biometry.here.name) did not match. Recovery is still pending."
        case .unconfirmed: SetupCheck.unconfirmed
        case .notSetUp: SetupCheck.notSetUp
        case .failed: "Recovery failed. Check the status and try again."
        }
    }
}
