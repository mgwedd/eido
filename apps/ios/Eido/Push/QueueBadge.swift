import Foundation
import Observation

/// How many approvals wait in the gate, shown on the Queue tab. A push names no count, so the app
/// asks the gate with the device session (`GET /api/gate/approvals`); the number lives in memory
/// only and is gone when the session locks or the device is lost.
@MainActor
@Observable
final class QueueBadge {
    /// Zero hides the badge.
    private(set) var count = 0

    private let gate: () -> GateClient?
    private let sessionRefused: () async -> Void
    private var open = false
    /// Bumped on every lock, so an answer that arrives after one is dropped.
    private var generation = 0

    init(gate: @escaping () -> GateClient?, sessionRefused: @escaping () async -> Void) {
        self.gate = gate
        self.sessionRefused = sessionRefused
    }

    /// Follows the app's phase: an open session reads the count, any other state clears it.
    func phaseChanged(_ phase: Phase) async {
        switch phase {
        case .launching, .recoveryKey: break
        case .locked, .enrolment: close()
        case .ready:
            open = true
            await refresh()
        }
    }

    /// Reads the count again: when the app comes to the front, and when an approval push arrives.
    /// A gate that cannot be reached leaves the last count; a refused session clears it.
    func refresh() async {
        guard open, let gate = gate() else { return }
        let started = generation
        do {
            let waiting = try await gate.pendingApprovals().count
            if started == generation { count = waiting }
        } catch APIError.http(let status, _) where status == 401 || status == 403 {
            guard started == generation else { return }
            close()
            await sessionRefused()
        } catch {
            return
        }
    }

    private func close() {
        open = false
        generation += 1
        count = 0
    }
}
