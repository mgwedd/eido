import Foundation

/// The demo's answers behind the edit form's pickers, and to a value the owner confirms.
enum DemoEditing {
    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/apple/targets") {
            return .ok([
                "calendars": [["id": "demo-calendar-home", "title": "Home"], ["id": "demo-calendar-work", "title": "Work"]],
                "reminderLists": [["id": "demo-list-errands", "title": "Errands"], ["id": "demo-list-boat", "title": "Boat"]],
            ])
        }
        if request.matches("GET", "/api/core/files/folders") {
            return .ok(["folders": ["Boat", "Boat/Insurance", "Workshop"], "truncated": false])
        }
        if request.matches("POST", "/api/core/extractions/*/confirm") {
            return .ok(["ok": true, "confirmedAt": demoStamp(world.now), "extractionConfirmed": true])
        }
        return nil
    }
}
