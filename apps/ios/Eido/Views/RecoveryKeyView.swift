import SwiftUI

/// The owner's recovery key, shown once after the gate's first enrolment.
struct RecoveryKeyView: View {
    let recoveryKey: String
    let onSaved: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Recovery key").font(.largeTitle.bold())
            Text("Store this key somewhere safe. It is shown once, and it is the only way back in if every device is lost.")
            Text(recoveryKey)
                .font(.title3.monospaced())
                .textSelection(.enabled)
                .padding()
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
            Spacer()
            Button(action: onSaved) {
                Text("I have stored it").frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
        }
        .padding()
    }
}
