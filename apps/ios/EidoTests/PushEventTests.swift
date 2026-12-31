import Foundation
import Testing

@testable import Eido

struct PushEventTests {
    /// The payload the gate builds in `apnsPayload`, written out by hand.
    private func gatePayload(category: String = "approval_waiting", id: String = "evt-1") -> [AnyHashable: Any] {
        [
            "aps": ["alert": ["loc-key": category], "category": category, "mutable-content": 1] as [String: Any],
            "v": 1,
            "category": category,
            "id": id,
        ]
    }

    @Test("the gate's id-only payload is read as its category and id")
    func readsGatePayload() {
        let event = PushEvent(userInfo: gatePayload(category: "execution_not_run", id: "0b6f"))
        #expect(event?.category == .executionNotRun)
        #expect(event?.id == "0b6f")
    }

    @Test("a routine's alert is read as its category", arguments: [
        ("routine_result", PushCategory.routineResult), ("routine_not_run", PushCategory.routineNotRun),
    ])
    func readsRoutineAlert(_ category: String, _ expected: PushCategory) {
        #expect(PushEvent(userInfo: gatePayload(category: category))?.category == expected)
    }

    @Test("a pending approval's push names the approval by its id, read exactly as the gate sent it")
    func readsApprovalId() {
        let approval = "3f2a9c1e-7b4d-4e8a-9f06-1c2d3e4f5a6b"
        let event = PushEvent(userInfo: gatePayload(id: approval))
        #expect(event?.category == .approvalWaiting)
        #expect(event?.id == "3f2a9c1e-7b4d-4e8a-9f06-1c2d3e4f5a6b")
    }

    @Test("a payload without the optional aps alert is still ours")
    func apsWithoutAlert() {
        var payload = gatePayload()
        payload["aps"] = ["category": "approval_waiting"]
        #expect(PushEvent(userInfo: payload)?.category == .approvalWaiting)
    }

    @Test("a payload carrying anything else is ignored", arguments: [
        "extra top-level key", "extra aps key", "alert with text", "alert as a string",
        "alert loc-key of another category", "version 2", "unknown category", "aps category differs",
        "empty id", "id over 64 characters", "numeric id", "missing id", "missing aps",
        "a count next to the id", "the intent kind next to the id",
    ])
    func ignoresAnythingElse(_ mutation: String) {
        var payload = gatePayload()
        var aps = payload["aps"] as? [String: Any] ?? [:]
        switch mutation {
        case "extra top-level key": payload["intent"] = "send mail to Ana"
        case "extra aps key": aps["sound"] = "default"; payload["aps"] = aps
        case "alert with text": aps["alert"] = ["loc-key": "approval_waiting", "body": "Reply to Ana"]; payload["aps"] = aps
        case "alert as a string": aps["alert"] = "Reply to Ana"; payload["aps"] = aps
        case "alert loc-key of another category": aps["alert"] = ["loc-key": "recovery_started"]; payload["aps"] = aps
        case "version 2": payload["v"] = 2
        case "unknown category": payload = gatePayload(category: "money_moved")
        case "aps category differs": aps["category"] = "recovery_started"; payload["aps"] = aps
        case "empty id": payload["id"] = ""
        case "id over 64 characters": payload["id"] = String(repeating: "a", count: 65)
        case "numeric id": payload["id"] = 7
        case "missing id": payload["id"] = nil
        case "missing aps": payload["aps"] = nil
        case "a count next to the id": payload["count"] = 3
        case "the intent kind next to the id": payload["kind"] = "email.send"
        default: Issue.record("unknown mutation \(mutation)")
        }
        #expect(PushEvent(userInfo: payload) == nil)
    }
}
