import SwiftUI

/// Whether someone used the recovery key, and stopping it with Face ID.
struct RecoveryCard: View {
    let session: Session
    @State private var model: RecoveryModel

    init(session: Session) {
        self.session = session
        _model = State(initialValue: RecoveryModel(session: session))
    }

    var body: some View {
        Loaded(loader: model.loader) { state in
            VStack(alignment: .leading, spacing: 16) {
                if let window = state.window {
                    TimelineView(.periodic(from: .now, by: 30)) { context in
                        pending(window, now: context.date)
                    }
                    stop
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        StateDot(state: .done)
                        Text("No one is trying to recover this eido.").foregroundStyle(Palette.ink)
                    }
                    .accessibilityElement(children: .combine)
                    HStack(spacing: 2) {
                        Text("Your recovery key is only where you stored it.").foregroundStyle(Palette.muted)
                        Tip(about: "About the recovery key",
                            text: "If you lose every device, the key opens eido again after 24 hours. In that time any of your devices can stop it. Neither this app nor your Mac can show it.")
                    }
                }
                if let failure = model.failure { ProblemNote(text: failure) }
            }
        }
        .reads(model.loader, in: session)
        .thingTitle(model.loader.value?.window == nil ? nil : "Someone used your recovery key")
        .sheet(isPresented: isKeyShown) {
            if let key = model.newKey { NewRecoveryKey(key: key, stored: model.keyStored) }
        }
    }

    private var isKeyShown: Binding<Bool> {
        Binding(get: { model.newKey != nil }, set: { if !$0 { model.keyStored() } })
    }

    private func pending(_ window: RecoveryWindow, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                StateDot(state: .waiting)
                Text(verbatim: headline(window, now: now)).font(.headline).foregroundStyle(Palette.waiting)
            }
            .accessibilityElement(children: .combine)
            Text("If this was not you, stop it now.").foregroundStyle(Palette.ink)
            Text(verbatim: "It started \(time(window.startedAt)) and runs out \(time(window.expiresAt)).").modifier(Aside())
        }
    }

    private func headline(_ window: RecoveryWindow, now: Date) -> String {
        switch window.stage(at: now) {
        case .waiting: "A new device can take over in \(RecoveryModel.left(until: window.maturesAt, now: now))"
        case .ready: "A new device can take over now"
        case .expired: "This recovery has run out"
        }
    }

    private func time(_ date: Date) -> String { date.formatted(date: .abbreviated, time: .shortened) }

    private var stop: some View {
        VStack(alignment: .leading, spacing: 8) {
            WorkButton(
                title: "Stop the recovery", isWorking: model.isCancelling, style: .primaryWide, symbol: Biometry.here.symbol
            ) {
                Task { await model.cancel() }
            }
            .disabled(model.isCancelling)
            Text("This also replaces your recovery key. You see the new one once.").modifier(Aside())
        }
    }
}

/// The key that replaces the one that was used. It can't be swiped away, because it is never shown
/// again.
private struct NewRecoveryKey: View {
    let key: String
    let stored: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("The recovery is stopped")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                Text("This is your new recovery key. The old one no longer works. Store it somewhere safe: it is shown this once, and it is the only way back in if you lose every device.")
                    .foregroundStyle(Palette.ink)
                Text(verbatim: key)
                    .font(.title3.monospaced())
                    .foregroundStyle(Palette.ink)
                    .privacySensitive()
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
                PrivateCopyButton(title: "Copy the key", text: key)
                Button("I have stored it", action: stored).buttonStyle(.primaryWide)
            }
            .padding(20)
        }
        .background(Palette.background)
        .interactiveDismissDisabled()
    }
}
