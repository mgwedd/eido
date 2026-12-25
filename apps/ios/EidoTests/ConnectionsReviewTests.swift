import Foundation
import Testing

@testable import Eido

struct ConnectionsManifestFactsTests {
    private static let rules = #"""
    {"auth":{"scopes":["files.read"],"type":"oauth2"},"description":"Files","egress":{"hosts":[{"host":"files.example.com",
    "methods":["GET","POST"],"pathPrefixes":["/v1"]}]},"health":{"backoff":{"baseMs":1000,"jitter":true}},
    "name":"drive","operations":[{"defaultTier":"approval","effect":"write","name":"file_move",
    "routes":[{"host":"files.example.com","method":"POST","pathPattern":"/v1/files/{id}"}]}],"version":2}
    """#

    @Test("every rule becomes the line the gate writes for it")
    func lines() throws {
        let facts = try #require(ManifestFacts.of(try StrictJSON.parse(Self.rules)))
        // As manifestFacts in packages/schemas prints this manifest.
        #expect(facts == [
            "file_move", "file_move: POST files.example.com/v1/files/{id}", #"file_move: defaultTier "approval""#,
            #"file_move: effect "write""#, "network: GET, POST files.example.com/v1 and below", "sign-in: files.read",
            #"sign-in: type "oauth2""#, #"health {"backoff":{"baseMs":1000,"jitter":true}}"#,
        ])
    }

    @Test("text that is not a connection's rules has no lines")
    func notRules() throws {
        #expect(ManifestFacts.of(try StrictJSON.parse(#"{"name":"drive","operations":[]}"#)) == nil)
        #expect(ManifestFacts.of(try StrictJSON.parse(Self.rules.replacingOccurrences(of: #""name":"file_move","#, with: ""))) == nil)
    }

    @Test("a line too long to show whole is cut into numbered parts, so a change at its end shows")
    func parts() throws {
        let scope = String(repeating: "a", count: 600)
        let facts = try #require(ManifestFacts.of(try StrictJSON.parse(
            Self.rules.replacingOccurrences(of: "files.read", with: scope))))
        // 60 characters name the line, and each part holds 500 - 60 - 20 = 420 of its 609.
        let name = "sign-in: " + String(repeating: "a", count: 51)
        #expect(facts.contains("\(name)… (part 1) sign-in: " + String(repeating: "a", count: 411)))
        #expect(facts.contains("\(name)… (part 2) " + String(repeating: "a", count: 189)))
    }

    @Test("the same value with its keys in another order is no change")
    func order() {
        // The gate's own two spellings of one unchanged rule: from a file, and as it stored it.
        let changes = ManifestFacts.changes(
            added: [#"ledgerMapping {"source":"drive","refField":"source_ref"}"#, "file_move"],
            removed: [#"ledgerMapping {"refField":"source_ref","source":"drive"}"#, #"send: scopes ["b","a"]"#])
        #expect(changes.added == ["file_move"])
        #expect(changes.removed == [#"send: scopes ["b","a"]"#])
    }

    @Test("a path with braces in it is left as it is")
    func braces() {
        #expect(ManifestFacts.inOrder("get: GET files.example.com/v1/{id}") == "get: GET files.example.com/v1/{id}")
    }
}

/// Reading a change and allowing it, against a gate that checks the signature.
@MainActor
struct ConnectionsReviewTests {
    private static let rules = #"""
    {"auth":{"scopes":[],"type":"oauth2"},"egress":{"hosts":[]},"name":"drive","operations":[{"defaultTier":"auto","effect":"read","name":"drive_list_files"},{"defaultTier":"approval","effect":"write","name":"file_move","reversibility":"irreversible"}]}
    """#

    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: ConnectionsModel

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        let held = gate
        held.prepares("/api/gate/connector-settings/drive/repin", .init(purpose: "manifest.pin", target: "drive", payload: Self.rules))
        held.answers("POST /api/gate/connector-settings/drive/repin/decision") { body in
            // This route takes the approval itself, not wrapped in a field.
            held.accepts(body)
                ? (200, #"{"connector":"drive","manifestHash":"f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017"}"#) : (403, SettingsTestGate.refusal)
        }
        model = ConnectionsModel(session: try settingsTestSession(gate.transport, signer: signer), connector: nil)
    }

    private func drifted(added: String = #""file_move""#, removed: String = "") throws -> Connector {
        try connectionsTestConnector("drive", #""enabled":false,"drift":{"added":[\#(added)],"removed":[\#(removed)]}"#)
    }

    @Test("what is new is named with what it does, and allowing it signs exactly those rules")
    func allows() async throws {
        let t = try Self()
        await t.model.openReview(try t.drifted())
        let review = try #require(t.model.review)
        #expect(review.kept == [ChangeLine(id: "drive_list_files", title: "List files", detail: "Only reads")])
        #expect(review.new.map(\.title) == ["Move files"])
        #expect(review.new.map(\.detail) == ["Changes things, can't be undone, asks you first"])
        #expect(t.signer.signCount == 0)
        await t.model.allow()
        #expect(t.gate.accepted == ["drive"])
        #expect(t.model.review == nil)
        #expect(t.model.notice == ConnectionsModel.Notice(text: "Google Drive is on again.", isProblem: false))
    }

    @Test("rules that are not the change on screen can't be opened", arguments: [
        (#""file_move","file_delete""#, ""), (#""file_move""#, #""drive_list_files""#),
    ])
    func different(added: String, removed: String) async throws {
        let t = try Self()
        await t.model.openReview(try t.drifted(added: added, removed: removed))
        #expect(t.model.review == nil)
        #expect(t.model.notice?.isProblem == true)
        #expect(t.signer.signCount == 0)
    }

    @Test("another connection's rules can't be opened")
    func otherConnection() async throws {
        let t = try Self()
        t.gate.prepares("/api/gate/connector-settings/drive/repin", .init(
            purpose: "manifest.pin", target: "drive", payload: Self.rules.replacingOccurrences(of: #""drive""#, with: #""gmail""#)))
        await t.model.openReview(try t.drifted())
        #expect(t.model.review == nil)
    }

    @Test("a paused connection also lists where the signed rules let it go and what it signs in for")
    func places() async throws {
        let t = try Self()
        let rules = #"""
        {"auth":{"scopes":["files.read"],"type":"oauth2"},"egress":{"hosts":[{"host":"files.example.com","methods":["GET"],"pathPrefixes":["/v1"]}]},"name":"drive","operations":[{"defaultTier":"approval","effect":"write","name":"file_move","routes":[{"host":"files.example.com","method":"POST","pathPattern":"/v1/files/{id}"},{"host":"files.example.com","method":"POST","pathPattern":"/v1/files/{id}"}]}]}
        """#
        t.gate.prepares("/api/gate/connector-settings/drive/repin", .init(purpose: "manifest.pin", target: "drive", payload: rules))
        await t.model.openReview(try t.drifted())
        let review = try #require(t.model.review)
        #expect(review.places.map(\.title) == ["What it can reach", "What it signs in for", "Move files"])
        #expect(review.places.map(\.detail) == [
            "GET files.example.com/v1 and below", "files.read", "POST files.example.com/v1/files/{id}",
        ])
    }

    @Test("a paused connection whose tools are the same still shows what one of them may now do")
    func sameTools() async throws {
        let t = try Self()
        let hash = "f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017"
        let paused = { (hash: String) in
            try connectionsTestConnector("drive", #""enabled":false,"drift":{"added":[],"removed":[]},"update":{"manifestHash":"\#(hash)","added":["file_move: defaultTier \"approval\""],"removed":["file_move: defaultTier \"forbidden\""]}"#)
        }
        await t.model.openReview(try paused(hash))
        let review = try #require(t.model.review)
        #expect(review.isPaused)
        #expect(review.new.map(\.detail) == [#"defaultTier "approval""#])
        #expect(review.gone.map(\.detail) == [#"defaultTier "forbidden""#])
        #expect(review.places.isEmpty)
        // Only the rules that were listed can be signed.
        await t.model.openReview(try paused(String(repeating: "a", count: 64)))
        #expect(t.model.review == nil)
    }

    @Test("without the whole difference, equal tool names are not called no change")
    func namesOnly() async throws {
        let t = try Self()
        await t.model.openReview(try t.drifted(added: ""))
        let review = try #require(t.model.review)
        #expect(review.unchanged.hasPrefix("The names of its tools are the same. Your Mac doesn't say what else changed"))
    }

    @Test("rules whose hosts or scopes can't be read can't be opened", arguments: [
        #"{"name":"drive","operations":[{"name":"file_move"}]}"#,
        #"{"auth":{"scopes":[]},"egress":{"hosts":[{"host":"files.example.com"}]},"name":"drive","operations":[{"name":"file_move"}]}"#,
    ])
    func unreadablePlaces(rules: String) async throws {
        let t = try Self()
        t.gate.prepares("/api/gate/connector-settings/drive/repin", .init(purpose: "manifest.pin", target: "drive", payload: rules))
        await t.model.openReview(try t.drifted())
        #expect(t.model.review == nil)
        #expect(t.signer.signCount == 0)
    }

    private func updated(hash: String, added: String) throws -> Connector {
        try connectionsTestConnector("drive", #""update":{"manifestHash":"\#(hash)","added":[\#(added)],"removed":["file_delete"]}"#)
    }

    @Test("newer rules are opened only when they are the ones that were listed, line by line")
    func update() async throws {
        let t = try Self()
        let line = #""file_move","file_move: effect \"write\"""#
        await t.model.openReview(try t.updated(hash: "f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017", added: line))
        let review = try #require(t.model.review)
        #expect(review.new.map(\.title) == ["Move files", "Move files"])
        #expect(review.new.last?.detail == #"effect "write""#)
        #expect(review.gone.map(\.title) == ["Delete files"])
        #expect(!review.isPaused)

        await t.model.openReview(try t.updated(hash: String(repeating: "a", count: 64), added: line))
        #expect(t.model.review == nil)
        await t.model.openReview(try t.updated(hash: "f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017", added: #""network: GET evil.example.com/ and below""#))
        #expect(t.model.review == nil)
    }

    @Test("an answer that names other rules than were signed is not called allowed")
    func otherAnswer() async throws {
        let t = try Self()
        t.gate.answers(
            "POST /api/gate/connector-settings/drive/repin/decision",
            #"{"connector":"drive","manifestHash":"\#(String(repeating: "c", count: 64))"}"#)
        await t.model.openReview(try t.drifted())
        await t.model.allow()
        #expect(t.model.notice?.text == ControlProblem.unconfirmed.message)
        #expect(t.model.notice?.isProblem == true)
    }

    @Test("rules the Mac does not have yet are said to be missing, and nothing is signed")
    func missing() async throws {
        let t = try Self()
        t.gate.answers("POST /api/gate/connector-settings/things/repin", 409,
                       #"{"error":{"code":"unavailable","message":"no reviewed manifest"}}"#)
        await t.model.openReview(try connectionsTestConnector("things", #""enabled":false,"drift":{"added":["x"],"removed":[]}"#))
        #expect(t.model.notice?.text.hasPrefix("The new rules for Things are not on your Mac yet") == true)
        #expect(t.signer.signCount == 0)
    }

    @Test("a tool eido does not know keeps the name it was sent with")
    func unknownTool() {
        #expect(ToolWords.plain("send_everything") == "send_everything")
    }
}

/// Connecting without a password, Google's sign-in and the bank's sync.
@MainActor
struct ConnectionsModelTests {
    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: ConnectionsModel
    private static let google = #"{"action":"connector.oauth.start","client":"write","clientId":"id-1","connector":"gmail"}"#

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        model = ConnectionsModel(session: try settingsTestSession(gate.transport, signer: signer), connector: nil)
    }

    /// The gate's Google routes, over the payload it prepared.
    private func googleSignIn(
        payload: String = ConnectionsModelTests.google, stored: Bool = true, page: String = "https://accounts.google.com/o/oauth2/v2/auth?state=1"
    ) {
        let gate = gate
        let inner = SettingsTestGate.Change(target: "connector_oauth:gmail", payload: payload)
        gate.answers("POST /api/gate/admin/connectors/google/prepare") { body in
            guard body["target"] as? String == "gmail" else { return (400, "{}") }
            return (200, #"{"approval":\#(gate.approval(inner)),"clientSecretStored":\#(stored)}"#)
        }
        gate.answers("POST /api/gate/admin/connectors/google/start") { body in
            body["target"] as? String == "gmail" && gate.accepts(body["approval"])
                ? (200, #"{"authorizationUrl":"\#(page)","flow":"f"}"#) : (403, SettingsTestGate.refusal)
        }
    }

    @Test("a signed sign-in gives Google's own page")
    func signsIn() async throws {
        let t = try Self()
        t.googleSignIn()
        #expect(await t.model.signIn(.gmail)?.absoluteString == "https://accounts.google.com/o/oauth2/v2/auth?state=1")
        #expect(t.gate.accepted == ["connector_oauth:gmail"])
    }

    @Test("a sign-in for something else than was tapped is not signed", arguments: [
        #"{"action":"connector.oauth.start","client":"read","clientId":"id-1","connector":"gmail"}"#,
        #"{"action":"connector.oauth.start","client":"write","clientId":"id-1","connector":"drive"}"#,
        #"{"action":"connector.oauth.start","client":"write","clientId":"","connector":"gmail"}"#,
        #"{"action":"connector.oauth.start","client":"write","clientId":"id-1","connector":"gmail","scope":"all"}"#,
    ])
    func otherSignIn(payload: String) async throws {
        let t = try Self()
        t.googleSignIn(payload: payload)
        #expect(await t.model.signIn(.gmail) == nil)
        #expect(t.signer.signCount == 0)
        #expect(t.model.notice?.text == ControlProblem.different.message)
    }

    @Test("an address that is not Google's is never opened", arguments: [
        "http://accounts.google.com/x", "https://accounts.google.com.evil.example/x", "https://accounts.google.com@evil.example/",
        "https://evil.example/accounts.google.com/",
    ])
    func otherPage(page: String) async throws {
        let t = try Self()
        t.googleSignIn(page: page)
        #expect(await t.model.signIn(.gmail) == nil)
        #expect(t.model.notice?.isProblem == true)
    }

    @Test("without Google's client secret on the Mac nothing is signed, and the step is said")
    func noSecret() async throws {
        let t = try Self()
        t.googleSignIn(stored: false)
        #expect(await t.model.signIn(.gmail) == nil)
        #expect(t.signer.signCount == 0)
        #expect(t.model.notice?.text
            == "Your Mac needs Google's client secret first. Sign in to Gmail once in eido on your Mac.")
    }

    @Test("connecting Things says whether it answered", arguments: [
        (#"{"connectors":[{"name":"things","health":"healthy","consecutiveFailures":0}]}"#, "Things is connected.", false),
        (#"{"connectors":[{"name":"things","health":"open","consecutiveFailures":1,"lastError":"not_open"}]}"#,
         "Things did not answer. Things is not open on your Mac.", true),
    ])
    func connects(answer: String, words: String, isProblem: Bool) async throws {
        let t = try Self()
        let gate = t.gate
        gate.prepares("/api/gate/admin/connectors/things/connect/prepare", .init(
            target: "connector_enable:things", payload: #"{"action":"connector.enable","connector":"things"}"#))
        gate.answers("POST /api/gate/admin/connectors/things/connect") { body in
            gate.accepts(body["approval"]) ? (200, answer) : (403, SettingsTestGate.refusal)
        }
        await t.model.connect("things")
        #expect(t.gate.accepted == ["connector_enable:things"])
        #expect(t.model.notice == ConnectionsModel.Notice(text: words, isProblem: isProblem))
    }

    @Test("a read turned down says why, and is not repeated by itself")
    func bankRefused() async throws {
        let t = try Self()
        t.gate.answers("POST /api/core/connectors/simplefin/sync", 409, #"{"status":"refused","reason":"connector_unavailable"}"#)
        await t.model.syncBank()
        #expect(t.model.notice?.text == "The bank connection is paused or failing. Nothing was synced.")
        #expect(t.gate.asked.filter { $0.hasSuffix("simplefin/sync") }.count == 1)
    }

    @Test("a status and an answer that do not agree is a failure, not a sync")
    func bankUnclear() {
        #expect(BankSync.notice(status: 200, BankSync(status: "refused", reason: "sync_failed", nextSyncAt: nil)).isProblem)
        #expect(BankSync.notice(status: 409, BankSync(status: "synced", reason: nil, nextSyncAt: nil)).isProblem)
        #expect(!BankSync.notice(status: 200, BankSync(status: "synced", reason: nil, nextSyncAt: nil)).isProblem)
    }

    @Test("a sync that failed on the Mac's side may have read the bank, and only a refusal did not", arguments: [
        (500, "No answer came back, so it is not known whether the bank was read."),
        (404, "eido could not sync the bank."),
    ])
    func bankUnknown(status: Int, words: String) {
        #expect(BankSync.notice(status: status, nil).text == words)
    }
}
