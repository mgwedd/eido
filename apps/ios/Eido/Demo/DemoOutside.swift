import Foundation

/// The demo's one outside AI, so that the question about it can be seen. Nothing is sent to it, whatever
/// is said: the demo answers inside the app.
enum DemoOutside {
    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        guard request.matches("GET", "/api/gate/access/outside") else { return nil }
        return .ok(["readers": [[
            "party": "anthropic", "name": "Anthropic", "asked": true,
            "reads": [["area": "calendar", "see": 65], ["area": "docs", "see": 65]],
        ]]])
    }
}
