import Foundation

/// What a push says. These are the only categories the gate sends (`ApnsCategory` in
/// `packages/gate/src/internal/push-apns.ts`).
enum PushCategory: String, Equatable, Sendable {
    case approvalWaiting = "approval_waiting"
    case recoveryStarted = "recovery_started"
    case executionNotRun = "execution_not_run"
    case connectorStopped = "connector_stopped"
    case routineResult = "routine_result"
    case routineNotRun = "routine_not_run"
    case manyChanges = "many_changes"
}

/// A push the gate sent: a category and an opaque id, and nothing else. For a waiting approval the
/// id is that approval's id, for many changes the id of the run in Activity; for the other
/// categories it is a fresh event id. The app learns what is waiting by asking the gate with its
/// session; the payload carries no content.
struct PushEvent: Equatable, Sendable {
    let category: PushCategory
    let id: String

    /// The payload's top-level keys, and the keys `aps` may hold, exactly as the gate builds them.
    private static let topLevelKeys: Set<String> = ["aps", "category", "id", "v"]
    private static let apsKeys: Set<String> = ["alert", "category", "mutable-content"]

    /// Nil unless the payload is exactly the id-only shape. A payload with any other key, a
    /// different version, a category that disagrees with the one in `aps`, or an alert that
    /// carries text is not ours and is ignored.
    init?(userInfo: [AnyHashable: Any]) {
        guard Set(userInfo.keys.compactMap { $0 as? String }) == Self.topLevelKeys,
              userInfo.count == Self.topLevelKeys.count,
              let version = userInfo["v"] as? Int, version == 1,
              let raw = userInfo["category"] as? String, let category = PushCategory(rawValue: raw),
              let id = userInfo["id"] as? String, (1...64).contains(id.count),
              let aps = userInfo["aps"] as? [String: Any],
              Set(aps.keys).isSubset(of: Self.apsKeys),
              aps["category"] as? String == raw
        else { return nil }
        if let alert = aps["alert"] {
            guard let alert = alert as? [String: Any], alert.count == 1,
                  alert["loc-key"] as? String == raw
            else { return nil }
        }
        self.category = category
        self.id = id
    }
}
