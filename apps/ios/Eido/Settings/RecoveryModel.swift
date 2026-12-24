import Foundation
import Observation

/// Whether someone started a recovery with the owner's recovery key, and stopping it. The key the
/// owner holds is never on the Mac or in the app. Stopping a recovery makes a new one, which the
/// gate sends this once, so it is shown until the owner says it is stored.
@MainActor
@Observable
final class RecoveryModel {
    struct State: Equatable, Sendable {
        /// Nil when no recovery is under way.
        let window: RecoveryWindow?
    }

    let loader: Loader<State>
    private(set) var isCancelling = false
    private(set) var failure: String?
    /// The key that replaces the one that was used. In memory only, until it is stored.
    private(set) var newKey: String?

    private let session: Session

    init(session: Session) {
        self.session = session
        let gate = session.gate
        loader = session.loader {
            guard let body = try await gate.status().recovery else { return State(window: nil) }
            // A recovery this app can't read must not look like none.
            guard let window = RecoveryWindow(body) else { throw APIError.invalidResponse }
            return State(window: window.stage(at: Date()) == .expired ? nil : window)
        }
    }

    /// True for the stop of one recovery, whichever it is: the gate alone knows its id.
    nonisolated static func isCancel(_ payload: JSONValue) -> Bool {
        guard let members = payload.members, members.count == 2, let id = payload["recoveryId"]?.string else { return false }
        return payload["action"]?.string == "recovery.cancel" && !id.isEmpty
    }

    func cancel() async {
        struct NewKey: Decodable, Sendable { let recoveryKey: String }
        guard !isCancelling else { return }
        isCancelling = true
        failure = nil
        defer { isCancelling = false }
        do {
            let control = ControlApproval(session)
            let checked = try await control.prepare(
                "/api/gate/passkey/recover/cancel/prepare",
                expected: ExpectedControl(target: "recovery_key", allows: { Self.isCancel($0) }))
            let answer: NewKey = try await control.submit(
                checked, to: "/api/gate/passkey/recover/cancel", reason: "Stop the recovery",
                body: { SignedControlBody(approval: $0) })
            newKey = answer.recoveryKey
        } catch {
            let problem = ControlProblem(error)
            switch problem {
            // It was stopped elsewhere, or ran out: the card reads again and says so.
            case .refused("not_found"): break
            case .cancelled: failure = "Not stopped. The recovery is still under way."
            case .unconfirmed:
                failure = "No answer came back, so it is not known whether this happened. If the recovery is gone, your recovery key was replaced and the new one was lost on the way."
            default: failure = problem.message
            }
            await session.check(after: problem)
        }
        session.changed()
    }

    /// The owner stored the new key: it leaves memory.
    func keyStored() { newKey = nil }

    /// "23h 41m", rounded up to whole minutes.
    nonisolated static func left(until end: Date, now: Date) -> String {
        let minutes = Int((max(0, end.timeIntervalSince(now)) / 60).rounded(.up))
        let hours = minutes / 60
        return hours > 0 ? "\(hours)h \(minutes % 60)m" : "\(minutes)m"
    }
}
