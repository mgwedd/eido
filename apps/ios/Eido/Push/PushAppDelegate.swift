import UIKit
import UserNotifications

/// The live system for push: notification permission, the APNs registration, and Safari for the
/// web app's approval card.
@MainActor
final class LivePushSystem: PushSystem {
    func requestAuthorization() async -> Bool {
        (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert])) ?? false
    }

    func registerForRemoteNotifications() { UIApplication.shared.registerForRemoteNotifications() }

    func unregisterForRemoteNotifications() { UIApplication.shared.unregisterForRemoteNotifications() }

    func clearDeliveredNotifications() {
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
    }

    func open(_ url: URL) { UIApplication.shared.open(url) }
}

/// Hands what the system delivers to the coordinator. The system can call the app delegate
/// before the SwiftUI app has built the coordinator, so the first token and tap wait here.
@MainActor
final class PushBridge {
    static let shared = PushBridge()

    var coordinator: PushCoordinator? {
        didSet {
            guard let coordinator else { return }
            if let data = waitingToken {
                waitingToken = nil
                Task { await coordinator.tokenReceived(data) }
            }
            if let tap = waitingTap {
                waitingTap = nil
                Task { await coordinator.tapped(tap) }
            }
        }
    }

    var queue: QueueBadge?

    private var waitingToken: Data?
    private var waitingTap: PushEvent?

    func tokenReceived(_ data: Data) {
        guard let coordinator else {
            waitingToken = data
            return
        }
        Task { await coordinator.tokenReceived(data) }
    }

    /// A push arrived while the app is in front: a new approval changes the queue's count.
    func delivered(_ event: PushEvent) {
        guard event.category == .approvalWaiting, let queue else { return }
        Task { await queue.refresh() }
    }

    func tapped(_ event: PushEvent?) {
        guard let event else { return }
        guard let coordinator else {
            waitingTap = event
            return
        }
        Task { await coordinator.tapped(event) }
    }
}

final class PushAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task { @MainActor in PushBridge.shared.tokenReceived(deviceToken) }
    }

    // A failed registration needs no handling: the next session asks again, and nothing is logged.

    /// In the foreground a push shows as a banner, but only one that is ours.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        guard let event = PushEvent(userInfo: notification.request.content.userInfo) else { return [] }
        await MainActor.run { PushBridge.shared.delivered(event) }
        return [.banner, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let event = PushEvent(userInfo: response.notification.request.content.userInfo)
        await MainActor.run { PushBridge.shared.tapped(event) }
    }
}
