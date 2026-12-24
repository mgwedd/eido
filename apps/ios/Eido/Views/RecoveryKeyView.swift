import SwiftUI

/// The owner's recovery key, shown once after the gate's first enrolment or a recovery. Without a
/// key: an answer that may have held one was lost.
struct RecoveryKeyView: View {
    let recoveryKey: String?
    let onSaved: () -> Void

    static let lost =
        "This iPhone is set up, but an answer from your Mac was lost on the way, and a new recovery key may have been lost with it. Your Mac can't show that key again or make another one."
    static let withoutIt =
        "Add a second device now, under Passkeys and devices. Should you lose every device, a one-time code made on the Mac itself still sets up a new one."

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text(recoveryKey == nil ? "No recovery key arrived" : "Recovery key")
                    .font(.largeTitle.bold())
                    .accessibilityAddTraits(.isHeader)
                if let recoveryKey {
                    Text("Store this key somewhere safe. It is shown once, and it is the only way back in if every device is lost.")
                    Text(verbatim: recoveryKey)
                        .font(.title3.monospaced())
                        .padding()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                    PrivateCopyButton(title: "Copy the key", text: recoveryKey)
                } else {
                    Text(verbatim: Self.lost)
                    Text(verbatim: Self.withoutIt)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
        }
        .safeAreaInset(edge: .bottom) {
            Button(action: onSaved) {
                Text(recoveryKey == nil ? "Continue" : "I have stored it").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .padding()
        }
    }
}
