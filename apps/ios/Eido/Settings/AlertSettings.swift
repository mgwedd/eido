import Foundation
import UserNotifications

/// Whether this iPhone lets eido show alerts, as the system says.
enum AlertPermission: Equatable, Sendable {
    case allowed, off, notAsked

    init(_ status: UNAuthorizationStatus) {
        switch status {
        case .authorized, .provisional, .ephemeral: self = .allowed
        case .notDetermined: self = .notAsked
        case .denied: self = .off
        @unknown default: self = .off
        }
    }

    static func read() async -> AlertPermission {
        await withCheckedContinuation { continuation in
            UNUserNotificationCenter.current().getNotificationSettings { settings in
                continuation.resume(returning: AlertPermission(settings.authorizationStatus))
            }
        }
    }

    var title: String {
        switch self {
        case .allowed: "Allowed on this iPhone"
        case .off: "Turned off on this iPhone"
        case .notAsked: "Not asked yet on this iPhone"
        }
    }
}

/// Whether the Mac can send alerts to an iPhone at all.
enum AlertSender: Equatable, Sendable {
    case ready, notSetUp, unknown

    /// The gate answers 503 to any registration while it has no push key, before it looks at the
    /// body. With one it refuses this empty body as invalid, so asking stores and changes nothing.
    static func read(_ api: APIClient) async -> AlertSender {
        guard let answer = try? await api.exchange(.post, "/api/gate/push/apns", body: Data("{}".utf8)) else {
            return .unknown
        }
        return of(status: answer.status, body: answer.body)
    }

    static func of(status: Int, body: Data) -> AlertSender {
        switch (status, APIClient.errorCode(in: body)) {
        case (503, "unavailable"): return .notSetUp
        case (400, "invalid_request"): return .ready
        default: return .unknown
        }
    }
}

/// What the settings say about alerts, from what this iPhone allows and what the Mac can do.
struct AlertStanding: Equatable, Sendable {
    let permission: AlertPermission
    let sender: AlertSender

    /// Nothing on this iPhone brings alerts from a Mac that sends none, so then nothing is offered.
    var canArrive: Bool { sender != .notSetUp }
    /// The owner was never asked, and a yes would bring alerts.
    var canAsk: Bool { sender == .ready && permission == .notAsked }
    /// The iPhone lists the app under notifications only once the owner was asked.
    var opensSettings: Bool { canArrive && permission != .notAsked }
}
