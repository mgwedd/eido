import Foundation

/// Why the app went back to enrolment. Kept across launches so the copy survives a relaunch.
enum EnrolmentLoss: String, Equatable, Sendable {
    /// The gate refused this device's key: it was revoked on the Mac, or the key is not known.
    case revoked
    /// The key is gone from the Secure Enclave: Face ID was re-enrolled, the passcode was turned off, or
    /// the app came to this iPhone from a backup of another. Deleting the app usually leaves the key,
    /// which only this app can use, with Face ID; setting the app up again replaces it.
    case keyLost
}

/// A new key was sent to the gate and no clear answer has come back, so the gate may know this iPhone.
enum UnsettledSetup: String, Equatable, Sendable {
    case enrolment
    case recovery
}

/// Light, dark, or as the iPhone is set.
enum Appearance: String, CaseIterable, Sendable {
    case system, light, dark
}

/// What the app remembers between launches. None of it is secret: the server address, whether
/// this device is enrolled, why it is not, whether the owner locked the app, how the app looks, and which
/// outside AIs they allowed.
/// The key is in the Secure Enclave and the session cookies are in the system's cookie storage.
protocol SettingsStore: AnyObject, Sendable {
    var origin: ServerOrigin? { get set }
    var isEnrolled: Bool { get set }
    var loss: EnrolmentLoss? { get set }
    /// Set until the gate has said whether it took the key it was sent.
    var unsettled: UnsettledSetup? { get set }
    /// The owner locked the app, so only Face ID opens it again, whatever session is left.
    var isLockedByOwner: Bool { get set }
    var appearance: Appearance { get set }
    /// The owner's yes or no to each AI outside eido, by its party (`OutsideModel`).
    var outside: [String: Bool] { get set }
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

    var unsettled: UnsettledSetup? {
        get { defaults.string(forKey: "unsettled").flatMap(UnsettledSetup.init(rawValue:)) }
        set { defaults.set(newValue?.rawValue, forKey: "unsettled") }
    }

    var isLockedByOwner: Bool {
        get { defaults.bool(forKey: "locked") }
        set { defaults.set(newValue, forKey: "locked") }
    }

    var appearance: Appearance {
        get { defaults.string(forKey: "appearance").flatMap(Appearance.init(rawValue:)) ?? .system }
        set { defaults.set(newValue.rawValue, forKey: "appearance") }
    }

    var outside: [String: Bool] {
        get { defaults.dictionary(forKey: "outside") as? [String: Bool] ?? [:] }
        set { defaults.set(newValue, forKey: "outside") }
    }
}
