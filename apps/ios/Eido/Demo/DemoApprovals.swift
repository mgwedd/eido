import Foundation

enum DemoApprovals {
    struct State {
        init(now: Date) {}
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        request.matches("GET", "/api/gate/approvals") ? .ok(["intents": []]) : nil
    }
}
