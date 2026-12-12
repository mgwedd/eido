import Foundation

/// Why the app went back to enrolment. Kept across launches so the copy survives a relaunch.
enum EnrolmentLoss: String, Equatable, Sendable {
    /// The gate refused this device's key: it was revoked on the Mac, or the key is not known.
    case revoked
    /// The key is gone from the Secure Enclave, because Face ID was re-enrolled or the app was
    /// reinstalled.
    case keyLost
}

/// What the app remembers between launches. None of it is secret: the server address, whether
/// this device is enrolled, and why it is not. The key is in the Secure Enclave and the session
/// cookies are in the system's cookie storage.
protocol SettingsStore: AnyObject, Sendable {
    var origin: ServerOrigin? { get set }
    var isEnrolled: Bool { get set }
    var loss: EnrolmentLoss? { get set }
}

final class UserDefaultsSettings: SettingsStore, @unchecked Sendable {
    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    var origin: ServerOrigin? {
        get { defaults.string(forKey: "origin").flatMap(ServerOrigin.init(parsing:)) }
        set { defaults.set(newValue?.string, forKey: "origin") }
    }

    var isEnrolled: Bool {
        get { defaults.bool(forKey: "enrolled") }
        set { defaults.set(newValue, forKey: "enrolled") }
    }

    var loss: EnrolmentLoss? {
        get { defaults.string(forKey: "loss").flatMap(EnrolmentLoss.init(rawValue:)) }
        set { defaults.set(newValue?.rawValue, forKey: "loss") }
    }
}
