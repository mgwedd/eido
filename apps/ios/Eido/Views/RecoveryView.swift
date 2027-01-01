import SwiftUI

/// Recovery with the owner's recovery key, reached from the first screen or the setup form. Starting it
/// opens a 24-hour delay on the gate; after that, this iPhone enrols a new Secure Enclave key. Cancelling
/// is done from another enrolled device or the web Admin page.
struct RecoveryView: View {
    let model: AppModel
    @State private var server = ""
    @State private var recoveryKey = ""
    @State private var isWorking = false
    @FocusState private var focus: SetupPlace?
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { proxy in
            TimelineView(.periodic(from: .now, by: 30)) { context in
                page(model.recoveryWindow, stage: model.recoveryWindow?.stage(at: context.date))
            }
            .onChange(of: model.recoveryNotice) { _, notice in
                guard let notice else { return }
                withAnimation(Motion.settle(reduceMotion)) {
                    proxy.scrollTo(Self.place(of: notice, isPending: model.recoveryWindow != nil), anchor: .center)
                }
            }
        }
        .navigationTitle("Recover")
        .navigationBarTitleDisplayMode(.inline)
        .solidBar()
        .onAppear { if server.isEmpty, let origin = model.recoveryOrigin ?? model.origin { server = origin.string } }
        .onChange(of: model.recoveryNotice) { _, notice in
            if let said = Self.message(notice) { AccessibilityNotification.Announcement(said).post() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await model.refreshRecovery() } }
        }
    }

    private func page(_ window: RecoveryWindow?, stage: RecoveryWindow.Stage?) -> some View {
        FootedPage {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 14) {
                    if let message = problem(at: .page) { SetupTrouble(text: message) }
                    if let window, let stage {
                        pending(window, stage: stage)
                    } else {
                        Text("Recovery waits 24 hours before this iPhone can finish it. Your other devices are alerted.")
                            .foregroundStyle(Palette.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .id(SetupPlace.page)
                if window == nil {
                    AddressField(text: $server, problem: problem(at: .address), focus: $focus)
                }
                // Asked for only where it is used: to start, and to finish.
                if stage == nil || stage == .ready { keyField }
            }
        } foot: {
            let isUnsettled = model.unsettled == .recovery
            if isUnsettled { SetupCheck(model: model) }
            if stage == nil {
                SetupButton(
                    title: "Start recovery", isWorking: isWorking, isMain: !isUnsettled, symbol: nil, model: model,
                    action: start)
            }
            if stage == .ready {
                SetupButton(
                    title: "Finish recovery with \(Biometry.here.name)", isWorking: isWorking, isMain: !isUnsettled, model: model,
                    action: finish)
            }
            if stage != nil, !isUnsettled {
                Button("Check status") { Task { await model.refreshRecovery() } }
                    .buttonStyle(.outlineWide)
                    .disabled(model.isBusy)
            }
        }
    }

    private var keyField: some View {
        SetupField(
            title: "Recovery key",
            note: "8 groups of 4 letters and digits, from when eido was first set up.",
            problem: problem(at: .secret)
        ) {
            SecureField("Recovery key", text: $recoveryKey, prompt: Text(verbatim: ""))
            .textInputAutocapitalization(.characters)
            .font(.body.monospaced())
            .submitLabel(.done)
            .focused($focus, equals: .secret)
        }
        .onTapGesture { focus = .secret }
        .id(SetupPlace.secret)
    }

    @ViewBuilder
    private func pending(_ window: RecoveryWindow, stage: RecoveryWindow.Stage) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            StateDot(state: Self.mark(stage), isOpen: stage == .waiting)
            Text(Self.stageTitle(stage)).font(.headline).foregroundStyle(Palette.ink)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        Text(Self.stageMessage(stage)).foregroundStyle(Palette.secondary)
        ThingRows {
            moment("Started", window.startedAt)
            moment("Ready from", window.maturesAt)
            moment("Ends", window.expiresAt)
        }
        if stage != .expired {
            Text("To cancel, use another device that is set up.").modifier(Aside())
        }
    }

    private func moment(_ title: String, _ date: Date) -> some View {
        ThingRow(title: title, detail: date.formatted(date: .abbreviated, time: .shortened)) { EmptyView() }
    }

    private func start() {
        work { await model.startRecovery(server: SetupText.address(server), recoveryKey: recoveryKey) }
    }

    private func finish() {
        work { await model.completeRecovery(recoveryKey: recoveryKey) }
    }

    private func work(_ step: @escaping @MainActor () async -> Void) {
        focus = nil
        Task {
            isWorking = true
            await step()
            isWorking = false
        }
    }

    private func problem(at place: SetupPlace) -> String? {
        if let notice = model.recoveryNotice, Self.place(of: notice, isPending: model.recoveryWindow != nil) == place {
            return Self.message(notice)
        }
        // Still so while it is being checked, and beside a mistyped key.
        return place == .page && model.unsettled == .recovery ? SetupCheck.unconfirmed : nil
    }

    /// Where a notice is said: beside what caused it. While a recovery is pending there is no address
    /// to change.
    static func place(of notice: RecoveryNotice, isPending: Bool) -> SetupPlace {
        switch notice {
        case .invalidServer, .offline: isPending ? .page : .address
        case .invalidKey: .secret
        case .refused, .ended, .notReady, .secureEnclaveUnavailable, .cancelled, .biometryFailed, .unconfirmed, .notSetUp,
             .failed: .page
        }
    }

    private static func mark(_ stage: RecoveryWindow.Stage) -> FlowState {
        switch stage {
        case .waiting: .done
        case .ready: .waiting
        case .expired: .stopped
        }
    }

    private static func stageTitle(_ stage: RecoveryWindow.Stage) -> String {
        switch stage {
        case .waiting: "Recovery pending"
        case .ready: "Ready to finish"
        case .expired: "This recovery lapsed"
        }
    }

    static func stageMessage(_ stage: RecoveryWindow.Stage) -> String {
        switch stage {
        case .waiting: "You can finish it here when the 24 hours are over."
        case .ready: "The 24 hours are over. Finishing makes a new key on this iPhone and shows a new recovery key."
        case .expired: "Check the status, then start again with your recovery key."
        }
    }

    static func message(_ notice: RecoveryNotice?) -> String? {
        switch notice {
        case nil: nil
        case .invalidServer: "That is not an eido address. Use the https address your Mac shows, port included."
        case .invalidKey: "Enter the recovery key you stored when eido was first set up."
        case .refused:
            "Recovery refused. The key may be wrong or already replaced, or the recovery is not ready or has lapsed."
        case .ended: "This recovery is no longer pending. It was cancelled from another device, or it lapsed."
        case .notReady: "The 24-hour delay has not ended, or this recovery has lapsed."
        case .offline: "Can't reach eido. Check that Tailscale is connected."
        case .secureEnclaveUnavailable:
            "This device can't make a Secure Enclave key. eido needs an iPhone with \(Biometry.here.name) and a passcode."
        case .cancelled: "\(Biometry.here.name) was cancelled. Recovery is still pending."
        case .biometryFailed: "\(Biometry.here.name) did not match. Recovery is still pending."
        case .unconfirmed: SetupCheck.unconfirmed
        case .notSetUp: SetupCheck.notSetUp
        case .failed: "Recovery failed. Check the status and try again."
        }
    }
}
