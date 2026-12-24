import Foundation
import Observation

/// What the app needs from the system for push, so tests can stand in for it.
@MainActor
protocol PushSystem: AnyObject {
    /// Asks the owner for permission to show alerts, once. True when alerts are allowed.
    func requestAuthorization() async -> Bool
    func registerForRemoteNotifications()
    func unregisterForRemoteNotifications()
    /// Removes the notifications already delivered, so a signed-out device shows none.
    func clearDeliveredNotifications()
    func open(_ url: URL)
}

/// A plain message for a tap that opens nothing.
enum PushNotice: Equatable {
    case nothingWaiting
    case unreachable
    case sessionEnded

    var title: String {
        switch self {
        case .nothingWaiting: "Nothing waiting"
        case .unreachable, .sessionEnded: "Could not open it"
        }
    }

    var message: String {
        switch self {
        case .nothingWaiting: "That approval was already decided, or is no longer waiting."
        case .unreachable: "Eido could not be reached. Check that you are on your tailnet and tap the notification again."
        case .sessionEnded: "Your session ended. Unlock Eido and tap the notification again."
        }
    }
}

/// Registers this device for push, keeps the gate's copy of the token current, and turns a tap on
/// a notification into the web app's approval card.
///
/// A push carries only a category and an opaque id; for an approval the id is the approval's. The
/// app asks the gate what is waiting with the device session, and opens the card whose id matches
/// there (approvals are signed in the web app), so a stale push opens nothing that was decided.
/// The app holds no token it was not given and logs nothing.
@MainActor
@Observable
final class PushCoordinator {
    private(set) var notice: PushNotice?

    private enum Standing { case launching, locked, open, lost }

    private let gate: () -> GateClient?
    private let origin: () -> ServerOrigin?
    private let system: any PushSystem
    private let sessionRefused: () async -> Void

    private var standing = Standing.launching
    private var authorization: Task<Bool, Never>?
    /// Whether the owner allows alerts; a token is useless to the gate without that.
    private var alertsAllowed = false
    private var token: String?
    /// The token the gate last accepted, so an unchanged token is not sent again.
    private var registered: String?
    /// A tap that arrived before the session was open; opened when it is.
    private var queued: PushEvent?

    init(
        gate: @escaping () -> GateClient?, origin: @escaping () -> ServerOrigin?,
        system: any PushSystem, sessionRefused: @escaping () async -> Void
    ) {
        self.gate = gate
        self.origin = origin
        self.system = system
        self.sessionRefused = sessionRefused
    }

    func dismissNotice() { notice = nil }

    // MARK: Session

    /// Follows the app's phase: a session registers the token, a lock keeps it, and losing the
    /// device unregisters.
    func phaseChanged(_ phase: Phase) async {
        switch phase {
        case .launching, .recoveryKey: break
        case .locked: lock()
        case .enrolment: deviceLost()
        case .ready: await sessionOpened()
        }
    }

    private func sessionOpened() async {
        standing = .open
        let task = authorization ?? Task { await system.requestAuthorization() }
        authorization = task
        alertsAllowed = await task.value
        guard alertsAllowed, standing == .open else { return }
        system.registerForRemoteNotifications()
        await sendToken()
        if let event = queued {
            queued = nil
            await open(event)
        }
    }

    private func lock() {
        if standing != .lost { standing = .locked }
    }

    /// The app is signing out while its session cookie is still held: ask the gate to drop this
    /// device's tokens, then forget them here. A refusal or no answer changes nothing: a revoked
    /// device's tokens are dropped by the gate itself, and the local cleanup runs either way.
    func signOut() async {
        if let gate = gate() { try? await gate.removeApns() }
        deviceLost()
    }

    /// Revoked, key lost or never enrolled: stop push for this device and forget what it held.
    /// The gate drops the tokens of a revoked device itself.
    private func deviceLost() {
        standing = .lost
        token = nil
        registered = nil
        queued = nil
        notice = nil
        system.unregisterForRemoteNotifications()
        system.clearDeliveredNotifications()
    }

    // MARK: Token

    /// The system gave this device a token, now or after it changed.
    func tokenReceived(_ data: Data) async {
        guard standing != .lost else { return }
        token = data.map { String(format: "%02x", $0) }.joined()
        await sendToken()
    }

    private func sendToken() async {
        guard standing == .open, alertsAllowed, let token, token != registered, let gate = gate() else { return }
        do {
            try await gate.registerApns(token: token)
            registered = token
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            await sessionRefused()
            return
        } catch {
            // Offline, or push not configured on the gate: the next session retries.
            return
        }
        // The token changed while the request was out.
        if self.token != token { await sendToken() }
    }

    // MARK: Taps

    /// The owner tapped a notification. Nil is a payload that is not ours: ignored.
    func tapped(_ event: PushEvent?) async {
        guard let event else { return }
        switch standing {
        case .launching, .locked: queued = event
        case .lost: break
        case .open: await open(event)
        }
    }

    private func open(_ event: PushEvent) async {
        guard let origin = origin() else { return }
        switch event.category {
        case .recoveryStarted: show(origin, "/settings/recovery")
        case .executionNotRun: show(origin, "/activity")
        case .connectorStopped: show(origin, "/connectors")
        case .routineResult, .routineNotRun: show(origin, "/")
        case .manyChanges: show(origin, "/activity", query: URLQueryItem(name: "run", value: event.id))
        case .approvalWaiting: await openApproval(event, origin: origin)
        }
    }

    private func openApproval(_ event: PushEvent, origin: ServerOrigin) async {
        guard let gate = gate() else { return }
        let waiting: [PendingApproval]
        do {
            waiting = try await gate.pendingApprovals()
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            notice = .sessionEnded
            await sessionRefused()
            return
        } catch {
            notice = .unreachable
            return
        }
        if let match = waiting.first(where: { $0.id == event.id }) {
            show(origin, "/queue", query: URLQueryItem(name: "intent", value: match.id))
        } else if waiting.count == 1, let only = waiting.first {
            show(origin, "/queue", query: URLQueryItem(name: "intent", value: only.id))
        } else if waiting.isEmpty {
            notice = .nothingWaiting
        } else {
            show(origin, "/queue")
        }
    }

    private func show(_ origin: ServerOrigin, _ path: String, query: URLQueryItem? = nil) {
        var components = URLComponents()
        components.scheme = "https"
        components.host = origin.host
        components.port = origin.port
        components.path = path
        components.queryItems = query.map { [$0] }
        if let url = components.url { system.open(url) }
    }
}
