import SwiftUI

/// The keys that open eido and approve in it: which one is this iPhone, taking one off, and a code
/// for a new device.
struct DevicesCard: View {
    let session: Session
    @State private var model: DevicesModel
    @State private var asking: DeviceKey?
    @Environment(AppModel.self) private var app

    init(session: Session) {
        self.session = session
        _model = State(initialValue: DevicesModel(session: session))
    }

    var body: some View {
        Loaded(loader: model.loader) { keys in
            VStack(alignment: .leading, spacing: 18) {
                active(keys)
                notes
                newDevice
                thisPhone(keys)
                removed(keys)
            }
        }
        .reads(model.loader, in: session)
        .confirmationDialog(
            asking?.current == true ? "Remove this iPhone?" : "Remove this device?", isPresented: isAsking,
            titleVisibility: .visible, presenting: asking
        ) { key in
            Button("Remove", role: .destructive) { Task { await remove(key) } }
        } message: { key in
            Text(verbatim: key.current
                ? "eido closes here and forgets your Mac. To use it again you need a new code from another device."
                : "It can no longer open eido or approve anything. \(key.detail).")
        }
    }

    private var isAsking: Binding<Bool> {
        Binding(get: { asking != nil }, set: { if !$0 { asking = nil } })
    }

    private func remove(_ key: DeviceKey) async {
        guard await model.remove(key), key.current else { return }
        await app.forgetDevice()
    }

    // MARK: The keys

    private func active(_ keys: [DeviceKey]) -> some View {
        ThingRows {
            ForEach(keys.filter { !$0.isRemoved }) { key in
                ThingRow(title: key.title, detail: detail(key, among: keys)) {
                    Image(systemName: key.isApp ? "iphone" : "person.badge.key")
                        .foregroundStyle(Palette.muted)
                        .accessibilityHidden(true)
                } trailing: {
                    if !key.current, key.canBeRemoved(among: keys) {
                        WorkButton(title: "Remove", isWorking: model.work == .removing(key.id), style: .outline) {
                            asking = key
                        }
                        .disabled(model.work != nil)
                        .accessibilityLabel("Remove \(key.title), key \(key.short)")
                    }
                }
            }
        }
    }

    private func detail(_ key: DeviceKey, among keys: [DeviceKey]) -> String {
        if key.current || key.canBeRemoved(among: keys) { return key.detail }
        return "\(key.detail). The last passkey can only be removed on your Mac."
    }

    @ViewBuilder
    private var notes: some View {
        if let failure = model.failure { ProblemNote(text: failure) }
        if let said = model.said { Text(verbatim: said).foregroundStyle(Palette.secondary) }
    }

    @ViewBuilder
    private func removed(_ keys: [DeviceKey]) -> some View {
        let old = keys.filter(\.isRemoved)
        if !old.isEmpty {
            DisclosureGroup {
                ThingRows {
                    ForEach(old) { key in
                        ThingRow(title: key.isApp ? "eido app" : "Passkey", detail: key.detail) { EmptyView() }
                    }
                }
            } label: {
                Text("Removed earlier, \(old.count)").leadingLines()
            }
            .foregroundStyle(Palette.muted)
            .frame(minHeight: 44)
            .multilineTextAlignment(.leading)
        }
    }

    // MARK: A new device

    @ViewBuilder
    private var newDevice: some View {
        if let code = model.code {
            VStack(alignment: .leading, spacing: 10) {
                Text(verbatim: code.code)
                    .font(.title2.monospaced().weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .privacySensitive()
                    .accessibilityLabel("Code: \(code.code.map(String.init).joined(separator: " "))")
                Text(verbatim: "Works once, until \(time(code.expiresAt)). It is not shown again.").foregroundStyle(Palette.ink)
                Text(verbatim: "On the new device, open the eido app, or \(session.origin.string)/enroll in a browser, and type it there.")
                    .modifier(Aside())
                Button("Done", action: model.closeCode).buttonStyle(.outline)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
            .task(id: code.code) { await model.expire(code) }
        } else {
            HStack(spacing: 2) {
                WorkButton(
                    title: "Add a device", isWorking: model.work == .makingCode, style: .outline,
                    symbol: Biometry.here.symbol
                ) {
                    Task { await model.makeCode() }
                }
                .disabled(model.work != nil)
                Tip(about: "About adding a device",
                    text: "You get a code for the new device. It works once, for ten minutes, and an earlier unused one stops working.")
            }
        }
    }

    private func time(_ stamp: String) -> String {
        ISODate.parse(stamp)?.formatted(date: .omitted, time: .shortened) ?? "ten minutes from now"
    }

    // MARK: This iPhone

    /// Not in the demo: there is no Mac to take it off.
    @ViewBuilder
    private func thisPhone(_ keys: [DeviceKey]) -> some View {
        if !session.isDemo, let own = keys.first(where: { $0.current && !$0.isRemoved }) {
            if own.canBeRemoved(among: keys) {
                WorkButton(title: "Remove this iPhone", isWorking: model.work == .removing(own.id), style: .outline) {
                    asking = own
                }
                .disabled(model.work != nil)
            } else {
                Text("This iPhone is the only key, so it can only be removed on your Mac.").modifier(Aside())
            }
        }
    }
}
