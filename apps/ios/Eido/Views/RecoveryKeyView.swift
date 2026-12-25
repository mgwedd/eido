import SwiftUI

/// The owner's recovery key, shown once after the gate's first enrolment or a recovery. Without a
/// key: an answer that may have held one was lost.
struct RecoveryKeyView: View {
    let recoveryKey: String?
    let onSaved: () -> Void
    @State private var isAsking = false

    static let lost =
        "This iPhone is set up, but an answer from your Mac was lost on the way, and a new recovery key may have been lost with it. Your Mac can't show that key again or make another one."
    static let withoutIt =
        "Add a second device now, under Passkeys and devices. Should you lose every device, a one-time code made on the Mac itself still sets up a new one."

    var body: some View {
        OpeningPage {
            VStack(alignment: .leading, spacing: 20) {
                Text(recoveryKey == nil ? "No recovery key arrived" : "Your recovery key")
                    .font(.title.weight(.semibold))
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                if let recoveryKey {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        StateDot(state: .waiting)
                        Text("Store it somewhere safe now, not only on this iPhone. It is shown once, and it is the way back in if you lose every device.")
                            .foregroundStyle(Palette.ink)
                    }
                    .accessibilityElement(children: .combine)
                    KeyGroups(recoveryKey: recoveryKey)
                    PrivateCopyButton(title: "Copy the key", text: recoveryKey)
                } else {
                    Text(verbatim: Self.lost).foregroundStyle(Palette.ink)
                    Text(verbatim: Self.withoutIt).foregroundStyle(Palette.ink)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } foot: {
            if recoveryKey == nil {
                Button("Continue", action: onSaved).buttonStyle(.primaryWide)
            } else {
                // One tap in passing must not lose the key for good.
                Button("I have stored it") { isAsking = true }
                    .buttonStyle(.primaryWide)
                    .confirmationDialog("Is the key stored?", isPresented: $isAsking, titleVisibility: .visible) {
                        Button("Yes, I have it", action: onSaved)
                        Button("Not yet", role: .cancel) {}
                    } message: {
                        Text("eido can't show it again.")
                    }
            }
        }
    }

    /// The key's parts, which its dashes divide.
    static func groups(of key: String) -> [String] { key.split(separator: "-").map(String.init) }

    /// The key sign by sign, with a pause after each part.
    static func spoken(_ key: String) -> String {
        groups(of: key).map { $0.map(String.init).joined(separator: " ") }.joined(separator: ", ")
    }
}

/// The key in short parts, as many beside each other as fit, to be read and copied by hand.
private struct KeyGroups: View {
    let recoveryKey: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            grid(columns: 4)
            grid(columns: 2)
            grid(columns: 1)
        }
        .font(.title2.monospaced().weight(.medium))
        .foregroundStyle(Palette.ink)
        .privacySensitive()
        .padding(16)
        .frame(maxWidth: .infinity)
        .background(Palette.well, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Recovery key: \(RecoveryKeyView.spoken(recoveryKey))")
    }

    private func grid(columns: Int) -> some View {
        let groups = RecoveryKeyView.groups(of: recoveryKey)
        return Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 14) {
            ForEach(Array(stride(from: 0, to: groups.count, by: columns)), id: \.self) { start in
                GridRow {
                    ForEach(start..<min(start + columns, groups.count), id: \.self) { index in
                        Text(verbatim: groups[index])
                    }
                }
            }
        }
    }
}
