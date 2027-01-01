import Foundation
import Testing

@testable import Eido

/// One connection, written out as the gate sends it.
func connectionsTestConnector(_ name: String, _ fields: String = "") throws -> Connector {
    let extra = fields.isEmpty ? "" : ",\(fields)"
    let base = fields.contains("\"enabled\"") ? "" : "\"enabled\":true,"
    let health = fields.contains("\"health\"") ? "" : "\"health\":\"healthy\","
    let text = "{\"name\":\"\(name)\",\(base)\(health)\"pinnedAt\":\"2026-10-01T09:00:00Z\",\"scopes\":[],\"consecutiveFailures\":0\(extra)}"
    return try JSONDecoder().decode(Connector.self, from: Data(text.utf8))
}

func connectionsTestSettings(_ connectors: [Connector], google: String = "{}", reader: String? = nil) throws -> ConnectorSettings {
    let targets = try JSONDecoder().decode([String: ConnectorSettings.GoogleClient].self, from: Data(google.utf8))
    return ConnectorSettings(connectors: connectors, asOf: nil, googleTargets: targets, messagesReader: reader)
}

struct ConnectionsProblemTests {
    private let now = ISODate.parse("2026-10-18T14:00:00Z") ?? .distantPast

    private func problem(_ name: String, _ fields: String = "") throws -> ConnectorProblem? {
        ConnectorProblem.of(try connectionsTestConnector(name, fields), now: now)
    }

    @Test("a connection that works, or was never set up, has no problem")
    func none() throws {
        #expect(try problem("gmail") == nil)
        #expect(try problem("gmail", #""enabled":false,"credentialStored":false,"lastError":"auth_failed""#) == nil)
    }

    @Test("a refused sign-in says where to sign in again", arguments: [
        ("gmail", "Google refused eido's access.", "Sign in again."),
        ("simplefin", "SimpleFIN refused eido's access.", "It needs a new setup token. Add it in eido on your Mac."),
        ("proton-calendar", "Proton Bridge refused the password.", "Enter the Bridge password again, in eido on your Mac."),
        ("apple-eventkit", "Your Mac does not let eido read Calendar and Reminders.",
         "On your Mac, allow Eido Helper in Privacy & Security. Then reconnect here."),
    ])
    func refused(name: String, why: String, step: String) throws {
        #expect(try problem(name, #""enabled":false,"health":"open","lastError":"auth_failed""#)
            == ConnectorProblem(why: why, step: step, needsOwner: true))
    }

    @Test("a connection that changed waits for the owner, before any other reason it is off")
    func changed() throws {
        let drift = try problem("drive", #""enabled":false,"lastError":"auth_failed","drift":{"added":["x"],"removed":[]}"#)
        #expect(drift?.why == "What Google Drive can do changed since you approved it, so eido paused it.")
        #expect(drift?.needsOwner == true)
        let moved = try problem("drive", #""enabled":false,"drift":{"added":[],"removed":[]}"#)
        #expect(moved?.why == "An eido update changed its rules for Google Drive, so eido paused it.")
    }

    @Test("eido tries again by itself and says when")
    func retries() throws {
        let failing = #""health":"degraded","lastError":"unavailable""#
        #expect(try problem("gmail", failing)
            == ConnectorProblem(why: "Google is not working right now.", step: "eido tries again by itself.", needsOwner: false))
        #expect(try problem("gmail", failing + #","nextAttemptAt":"2026-10-18T13:59:00Z""#)?.step
            == "eido tries again on its next check.")
        let later = try #require(try problem("gmail", failing + #","nextAttemptAt":"2026-10-21T13:59:00Z""#))
        #expect(later.step.hasPrefix("eido tries again on "))
        #expect(!later.needsOwner)
    }

    @Test("Things needs the owner only when it is stuck")
    func things() throws {
        let slow = #""health":"degraded","lastError":"timeout","lastSuccessAt":"2026-10-18T13:00:00Z""#
        #expect(try problem("things", slow)?.needsOwner == false)
        #expect(try problem("things", #""health":"degraded","lastError":"timeout""#)?.why == "Things is not answering.")
        #expect(try problem("things", #""health":"open","lastError":"not_open""#)?.needsOwner == true)
        #expect(try problem("things", #""health":"degraded","lastError":"not_open""#)?.needsOwner == false)
    }

    @Test("Bridge that keeps not answering has to be opened on the Mac")
    func bridge() throws {
        #expect(try problem("proton-mail", #""health":"open","lastError":"handshake_failed""#)?.step
            == "Open Proton Mail Bridge on your Mac. eido connects again within about a minute.")
        #expect(try problem("proton-mail", #""health":"degraded","lastError":"handshake_failed""#)?.needsOwner == false)
    }

    @Test("a health this app does not know is not called working")
    func unknownHealth() throws {
        #expect(try problem("gmail", #""health":"resting""#)?.why == "Google did not answer.")
    }

    @Test("the Mac is offline when two services could not be reached and Gmail does not work")
    func macOffline() throws {
        let unreachable = #""health":"open","lastError":"unreachable""#
        let gmail = try connectionsTestConnector("gmail", unreachable)
        let drive = try connectionsTestConnector("drive", unreachable)
        let bank = try connectionsTestConnector("simplefin", unreachable)
        #expect(!ConnectorProblem.macIsOffline([gmail, drive]), "both are Google: one service")
        #expect(ConnectorProblem.macIsOffline([gmail, bank]))
        #expect(!ConnectorProblem.macIsOffline([try connectionsTestConnector("gmail"), drive, bank]))
    }
}

struct ConnectionsMapTests {
    private let now = ISODate.parse("2026-10-18T14:00:00Z") ?? .distantPast

    private func picture(_ connectors: [Connector]) throws -> ConnectionMap {
        ConnectionMap(try connectionsTestSettings(connectors), now: now)
    }

    @Test("what stopped comes first, then what waits, then what works, and the rest is not connected")
    func order() throws {
        let map = try picture([
            try connectionsTestConnector("gmail", #""lastSuccessAt":"2026-10-18T13:56:00Z""#),
            try connectionsTestConnector("drive", #""enabled":false,"drift":{"added":["x"],"removed":[]}"#),
            try connectionsTestConnector("things", #""enabled":false,"lastError":"auth_failed""#),
            try connectionsTestConnector("simplefin", #""credentialStored":false"#),
            try connectionsTestConnector("a-new-one"),
        ])
        #expect(map.nodes.map(\.id) == ["things", "drive", "gmail", "a-new-one"])
        #expect(map.nodes.map(\.state) == [.stopped, .waiting, .done, .done])
        #expect(map.nodes.map(\.status) == ["Stopped", "Paused, it changed", "Synced 4 min ago", "Not synced yet"])
        #expect(map.unconnected.map(\.id)
            == ["proton-mail", "proton-calendar", "simplefin", "files", "apple-eventkit", "messages"])
        #expect(map.title == "2 connections need you")
    }

    @Test("Bridge stopping both Proton connections is drawn once, and either of them opens it")
    func bridge() throws {
        let closed = #""health":"open","lastError":"handshake_failed""#
        let map = try picture([
            try connectionsTestConnector("proton-mail", closed), try connectionsTestConnector("proton-calendar", closed),
        ])
        #expect(map.nodes.map(\.name) == ["Proton Bridge"])
        #expect(map.nodes.first?.memberNames == ["Proton Mail", "Proton Calendar"])
        #expect(map.nodes.first?.problem?.why == "Proton Bridge is not answering.")
        #expect(map.node("proton-calendar")?.id == "cause-bridge")
    }

    @Test("one Proton connection that changed is not blamed on Bridge")
    func bridgeAlone() throws {
        let map = try picture([
            try connectionsTestConnector("proton-mail", #""health":"open","lastError":"handshake_failed""#),
            try connectionsTestConnector("proton-calendar", #""enabled":false,"drift":{"added":["x"],"removed":[]}"#),
        ])
        #expect(map.nodes.map(\.id) == ["proton-mail", "proton-calendar"])
    }

    @Test("a Mac without internet stands for all it could not reach, and needs nothing from the owner")
    func offline() throws {
        let unreachable = #""health":"open","lastError":"unreachable""#
        let map = try picture([
            try connectionsTestConnector("gmail", unreachable), try connectionsTestConnector("simplefin", unreachable),
            try connectionsTestConnector("things"),
        ])
        #expect(map.nodes.map(\.id) == ["cause-internet", "things"])
        #expect(map.nodes.first?.memberNames == ["Gmail", "Bank"])
        #expect(map.title == "Your Mac's internet: stopped")
    }

    @Test("newer rules wait while the connection goes on working")
    func update() throws {
        let map = try picture([try connectionsTestConnector(
            "gmail", #""update":{"manifestHash":"\#(String(repeating: "a", count: 64))","added":["send"],"removed":[]}"#)])
        #expect(map.nodes.first?.state == .waiting)
        #expect(map.nodes.first?.problem == nil)
    }
}

/// What one tap offers, so that no button is drawn that the gate would refuse.
struct ConnectionsStepTests {
    private let now = ISODate.parse("2026-10-18T14:00:00Z") ?? .distantPast

    private func step(_ id: String, _ connector: Connector? = nil, google: String = "{}", reader: String? = nil) throws -> ConnectionStep? {
        ConnectionStep.of(id, in: try connectionsTestSettings(connector.map { [$0] } ?? [], google: google, reader: reader), now: now)
    }

    @Test("Gmail signs in again with Google when its sign-in was refused, and not for a passing failure")
    func gmail() throws {
        let refused = try connectionsTestConnector("gmail", #""enabled":false,"lastError":"auth_failed""#)
        #expect(try step("gmail", refused) == .google([.gmail]))
        #expect(try step("gmail", refused, google: #"{"gmail-read":{"clientIdConfigured":true}}"#) == .google([.gmail, .gmailRead]))
        #expect(try step("gmail", connectionsTestConnector("gmail", #""health":"degraded","lastError":"timeout""#)) == nil)
        #expect(try step("gmail", refused, google: #"{"gmail":{"clientIdConfigured":false}}"#)
            == .onMac("Google sign-in is not set up on your Mac yet. Set it up in eido there first."))
    }

    @Test("a missing sign-in for reading is offered while Gmail itself works")
    func reading() throws {
        let missing = #"{"gmail":{"clientIdConfigured":true},"gmail-read":{"clientIdConfigured":true,"credentialStored":false}}"#
        #expect(try step("gmail", connectionsTestConnector("gmail"), google: missing) == .google([.gmailRead]))
    }

    @Test("Things reconnects from here only where the gate would turn it back on")
    func things() throws {
        #expect(try step("things") == .connect(isAgain: false))
        #expect(try step("things", connectionsTestConnector("things", #""enabled":false,"lastError":"auth_failed""#))
            == .connect(isAgain: true))
        #expect(try step("things", connectionsTestConnector("things", #""enabled":false"#)) == nil)
        #expect(try step("things", connectionsTestConnector("things")) == nil)
    }

    @Test("a change is reviewed first, whatever else is wrong")
    func review() throws {
        let drifted = try connectionsTestConnector(
            "things", #""enabled":false,"lastError":"auth_failed","drift":{"added":[],"removed":["x"]},"update":{"manifestHash":"\#(String(repeating: "a", count: 64))","added":[],"removed":["x"]}"#)
        #expect(try step("things", drifted) == .review)
        #expect(ConnectorProblem.of(drifted, now: now)?.step == "Review the change to turn it back on.")
    }

    @Test("a change the Mac has no new rules for offers no button, and says that there is nothing to allow")
    func nothingToAllow() throws {
        let drifted = try connectionsTestConnector(
            "things", #""enabled":false,"lastError":"auth_failed","drift":{"added":[],"removed":["x"]}"#)
        #expect(try step("things", drifted) == nil)
        #expect(ConnectorProblem.of(drifted, now: now)?.step
            == "eido has no set-up that fits this yet, so there is nothing to allow.")
    }

    @Test("a connection that needs a secret names the step on the Mac")
    func onMac() throws {
        #expect(try step("proton-mail") == .onMac("It needs the Proton Bridge password. Enter it in eido on your Mac."))
        #expect(try step("messages", reader: "no_full_disk_access")
            == .onMac("On your Mac, allow the Messages reader Full Disk Access."))
    }
}
