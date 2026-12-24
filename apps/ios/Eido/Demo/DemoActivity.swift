import Foundation

enum DemoActivity {
    struct State {
        init(now: Date) {}
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? { nil }
}
