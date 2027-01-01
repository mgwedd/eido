import LocalAuthentication

/// How this iPhone knows its owner. The one place that says Face ID or Touch ID, and shows its mark.
enum Biometry: Sendable {
    case faceID, touchID

    /// What this iPhone has. It never changes, and asking for it prompts nobody.
    static let here: Biometry = {
        let context = LAContext()
        // The system fills in the type only once it was asked whether it can be used.
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        return Biometry(context.biometryType)
    }()

    /// Where the system names none, as a simulator may, it is Face ID.
    init(_ type: LABiometryType) { self = type == .touchID ? .touchID : .faceID }

    var name: String {
        switch self {
        case .faceID: "Face ID"
        case .touchID: "Touch ID"
        }
    }

    /// The system's own symbol for it.
    var symbol: String {
        switch self {
        case .faceID: "faceid"
        case .touchID: "touchid"
        }
    }
}
