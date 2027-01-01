import Foundation
import Testing

@testable import Eido

/// Made-up answers of `GET /setup`, in the shape of `gate-setup.schema.json`.
enum SetupAnswers {
    static let command = #"{"kind":"terminal","label":"Install it","command":"pnpm stack:install"}"#

    static func step(
        _ id: String, _ state: String = "todo", optional: Bool = false, ticks: Bool = true, action: String = command
    ) -> String {
        #"{"id":"\#(id)","version":2,"title":"Step \#(id)","state":"\#(state)","optional":\#(optional),"action":\#(action),"ticks":\#(ticks)}"#
    }

    static func feature(_ id: String, _ state: String, needed: Bool = false, _ steps: [String]) -> String {
        #"{"id":"\#(id)","title":"Feature \#(id)","group":"start","needed":\#(needed),"tip":"What it is.","state":"\#(state)","steps":[\#(steps.joined(separator: ","))]}"#
    }

    static func problem(
        _ check: String, _ code: String, _ level: String, says: String = "It is so.", feature: String = "mac"
    ) -> String {
        #"{"check":"\#(check)","code":"\#(code)","feature":"\#(feature)","title":"This Mac","level":"\#(level)","says":"\#(says)","means":"You lose something.","fix":\#(command)}"#
    }

    static func page(
        mac: String = "answering", features: [String] = [], problems: [String] = [], forYou: [String] = [],
        settled: Bool = false
    ) -> String {
        let keys = forYou.map { "\"\($0)\"" }.joined(separator: ",")
        return #"{"mac":"\#(mac)","features":[\#(features.joined(separator: ","))],"problems":[\#(problems.joined(separator: ","))],"settled":\#(settled),"forYou":[\#(keys)],"repaired":[{"says":"Started the AI model again.","at":"2026-05-01T08:00:00.000Z"}]}"#
    }

    static func decoded(_ text: String) throws -> SetupPage {
        try JSONDecoder().decode(SetupPage.self, from: Data(text.utf8))
    }
}
