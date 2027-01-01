import Foundation
import Observation

/// What the app needs from the system for push, so tests can stand in for it.
@MainActor
protocol PushSystem: AnyObject {
    /// Whether this iPhone lets the app show alerts. Never asks.
    func permission() async -> AlertPermission
    /// Asks the owner for permission to show alerts, once. True when alerts are allowed.
    func requestAuthorization() async -> Bool
    func registerForRemoteNotifications()
    func unregisterForRemoteNotifications()
    /// Removes the notifications already delivered, so a signed-out device shows none.
    func clearDeliveredNotifications()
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
        case .unreachable: "Can't reach your Mac. Check that Tailscale is connected and tap the notification again."
        case .sessionEnded: "Your session ended. Unlock eido and tap the notification again."
        }
    }
}

/// Registers this device for push, keeps the gate's copy of the token current, and turns a tap on
/// a notification into the card that settles it.
///
/// A push carries only a category and an opaque id; for an approval the id is the approval's. The
/// app asks the gate what is waiting with the device session, and opens the approval whose id
/// matches there, so a stale push opens nothing that was decided. Opening one approves nothing.
/// The app holds no token it was not given and logs nothing.
@MainActor
@Observable
final class PushCoordinator {
    private(set) var notice: PushNotice?

    private enum Standing { case launching, locked, open, lost }

    private let gate: () -> GateClient?
    /// Opens a card over the chat.
    private let open: (ThingRef) -> Void
    private let system: any PushSystem
    private let sessionRefused: () async -> Void
    /// Whether the open session still waits for the gate's word, after the app was in the background.
    private let isHeld: () -> Bool

    private var standing = Standing.launching
    private var isAsking = false
    /// Whether the owner allows alerts; a token is useless to the gate without that.
    private var alertsAllowed = false
    private var token: String?
    /// The token the gate last accepted, so an unchanged token is not sent again.
    private var registered: String?
    /// A tap that arrived before the session was open and confirmed; opened when it is.
    private var queued: PushEvent?

    init(
        gate: @escaping () -> GateClient?, open: @escaping (ThingRef) -> Void,
        system: any PushSystem, sessionRefused: @escaping () async -> Void, isHeld: @escaping () -> Bool
    ) {
        self.gate = gate
        self.open = open
        self.system = system
        self.sessionRefused = sessionRefused
        self.isHeld = isHeld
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
        await settleQueued()
        await followPermission()
    }

    /// The app came back and the gate said that the session still runs. The owner may have been in the
    /// iPhone's settings meanwhile.
    func sessionConfirmed() async {
        await settleQueued()
        await followPermission()
    }

    /// Registers where the owner allows alerts. Never asks for that.
    private func followPermission() async {
        alertsAllowed = await system.permission() == .allowed
        guard alertsAllowed, standing == .open else { return }
        system.registerForRemoteNotifications()
        await sendToken()
    }

    /// Asks the owner to allow alerts, when nobody has yet and the Mac says that it can send them. Called
    /// after the owner decided something that waited, which is what an alert would have told them of, and
    /// when they ask for alerts themselves.
    func offerAlerts() async {
        guard standing == .open, !isHeld(), !isAsking, let gate = gate() else { return }
        isAsking = true
        defer { isAsking = false }
        guard await system.permission() == .notAsked, await AlertSender.read(gate.api) == .ready,
              standing == .open, !isHeld() else { return }
        if await system.requestAuthorization() { await followPermission() }
    }

    private func settleQueued() async {
        guard standing == .open, !isHeld(), let event = queued else { return }
        queued = nil
        await settle(event)
    }

    private func lock() {
        if standing != .lost { standing = .locked }
    }

    /// The app signed out: push stops here at once, then the gate is asked to drop this device's tokens,
    /// with the `cookies` of the session that was open. A refusal or no answer changes nothing: a
    /// revoked device's tokens are dropped by the gate itself.
    func signOut(from gate: GateClient, carrying cookies: [String: String]) async {
        deviceLost()
        guard !cookies.isEmpty else { return }
        try? await gate.removeApns(carrying: cookies)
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
        case .open: if isHeld() { queued = event } else { await settle(event) }
        }
    }

    private func settle(_ event: PushEvent) async {
        switch event.category {
        case .recoveryStarted: open(ThingRef(.recovery))
        case .executionNotRun: open(ThingRef(.done))
        case .connectorStopped: open(ThingRef(.connections))
        case .routineResult, .routineNotRun: open(ThingRef(.routines))
        case .manyChanges: open(ThingRef(.done, ["run": event.id]))
        case .approvalWaiting: await openApproval(event)
        }
    }

    private func openApproval(_ event: PushEvent) async {
        guard let gate = gate() else { return }
        let waiting: [WaitingItem]
        do {
            waiting = try await gate.waitingApprovals()
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            notice = .sessionEnded
            await sessionRefused()
            return
        } catch {
            notice = .unreachable
            return
        }
        if let match = waiting.first(where: { $0.id == event.id }) {
            open(ThingRef(.waiting, ["intent": match.id]))
        } else if waiting.count == 1, let only = waiting.first {
            open(ThingRef(.waiting, ["intent": only.id]))
        } else if waiting.isEmpty {
            notice = .nothingWaiting
        } else {
            open(ThingRef(.waiting))
        }
    }
}
