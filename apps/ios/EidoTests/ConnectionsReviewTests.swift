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
}

/// Reading a change and allowing it, against a gate that checks the signature.
@MainActor
struct ConnectionsReviewTests {
    private static let rules = #"""
    {"auth":{"scopes":[],"type":"oauth2"},"egress":{"hosts":[]},"name":"drive","operations":[{"defaultTier":"auto","effect":"read","name":"drive_list_files"},{"defaultTier":"approval","effect":"write","name":"file_move","reversibility":"irreversible"}]}
    """#

    /// The hash of `rules`.
    private static let hash = "f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017"

    private let signer = SoftwareSigner(hasKey: true)
    private let gate: SettingsTestGate
    private let model: ConnectionsModel

    /// The gate puts `rules` up to be signed only when they are asked for by their hash.
    private static func offer(_ rules: String, on gate: SettingsTestGate) {
        gate.answers("POST /api/gate/connector-settings/drive/repin") { body in
            guard body.count == 1, let shown = body["manifestHash"] as? String else {
                return (400, #"{"code":"invalid_request","message":"No."}"#)
            }
            guard shown == editHash(rules) else { return (409, #"{"code":"stale","message":"No."}"#) }
            return (200, gate.approval(.init(purpose: "manifest.pin", target: "drive", payload: rules)))
        }
    }

    private init() throws {
        gate = try SettingsTestGate(signer: signer)
        let held = gate
        Self.offer(Self.rules, on: held)
        held.answers("POST /api/gate/connector-settings/drive/repin/decision") { body in
            // This route takes the approval itself, not wrapped in a field.
            held.accepts(body)
                ? (200, #"{"connector":"drive","manifestHash":"f78bd029dd2ba5620d831bdfe8c7f6e79cf62ad3f0309a9311e6977ab81a2017"}"#) : (403, SettingsTestGate.refusal)
        }
        model = ConnectionsModel(session: try settingsTestSession(gate.transport, signer: signer), connector: nil)
    }

    /// Drive, paused, with the new rules whose hash is `hash` and what they are said to add and remove.
    private func drifted(
        added: String = #""file_move""#, removed: String = "", hash: String = ConnectionsReviewTests.hash
    ) throws -> Connector {
        try connectionsTestConnector("drive", #""enabled":false,"drift":{"added":["file_move"],"removed":[]},"update":{"manifestHash":"\#(hash)","added":[\#(added)],"removed":[\#(removed)]}"#)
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
        let asked = try #require(t.gate.transport.requests.first { $0.url?.lastPathComponent == "repin" }?.httpBody)
        #expect(try editJSON(String(decoding: asked, as: UTF8.self)) == ["manifestHash": .string(Self.hash)])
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
        let rules = Self.rules.replacingOccurrences(of: #""drive""#, with: #""gmail""#)
        Self.offer(rules, on: t.gate)
        await t.model.openReview(try t.drifted(hash: editHash(rules)))
        #expect(t.model.review == nil)
        #expect(t.model.notice?.text.hasPrefix("What your Mac prepared is not the change shown here") == true)
    }

    @Test("rules that are not the ones asked for can't be opened")
    func otherRules() async throws {
        let t = try Self()
        // They hold every line that was listed, and one tool more.
        let wider = Self.rules.replacingOccurrences(
            of: #""operations":["#, with: #""operations":[{"defaultTier":"auto","effect":"write","name":"file_delete"},"#)
        t.gate.prepares("/api/gate/connector-settings/drive/repin", .init(purpose: "manifest.pin", target: "drive", payload: wider))
        await t.model.openReview(try t.drifted())
        #expect(t.model.review == nil)
        #expect(t.signer.signCount == 0)
    }

    @Test("a change that is another one by now is read again, and nothing is signed")
    func stale() async throws {
        let t = try Self()
        let hash = Self.hash
        t.gate.answers("GET /api/gate/connector-settings", #"""
        {"asOf":"2026-10-18T14:00:00Z","connectors":[{"name":"drive","enabled":false,"health":"healthy",
        "drift":{"added":["file_move"],"removed":[]},"update":{"manifestHash":"\#(hash)","added":["file_move"],"removed":[]}}]}
        """#)
        await t.model.openReview(try t.drifted(hash: String(repeating: "a", count: 64)))
        #expect(t.model.review == nil)
        #expect(t.model.notice == ConnectionsModel.Notice(
            text: "The change is not the one listed here any more, so nothing was allowed. Review it as it is now.",
            isProblem: true))
        #expect(t.signer.signCount == 0)
        // What was read again is the one the gate has, and that one opens.
        await t.model.openReview(try #require(t.model.loader.value?.settings.connector("drive")))
        #expect(t.model.review?.new.map(\.title) == ["Move files"])
    }

    @Test("a paused connection whose tools are the same still shows what one of them may now do")
    func sameTools() async throws {
        let t = try Self()
        await t.model.openReview(try t.drifted(
            added: #""file_move: defaultTier \"approval\"""#, removed: #""file_move: defaultTier \"forbidden\"""#))
        let review = try #require(t.model.review)
        #expect(review.isPaused)
        #expect(review.new.map(\.detail) == [#"defaultTier "approval""#])
        #expect(review.gone.map(\.detail) == [#"defaultTier "forbidden""#])
    }

    @Test("rules whose hosts or scopes can't be read can't be opened", arguments: [
        #"{"name":"drive","operations":[{"name":"file_move"}]}"#,
        #"{"auth":{"scopes":[]},"egress":{"hosts":[{"host":"files.example.com"}]},"name":"drive","operations":[{"name":"file_move"}]}"#,
    ])
    func unreadablePlaces(rules: String) async throws {
        let t = try Self()
        Self.offer(rules, on: t.gate)
        await t.model.openReview(try t.drifted(hash: editHash(rules)))
        #expect(t.model.review == nil)
        #expect(t.signer.signCount == 0)
    }

    private func updated(hash: String = ConnectionsReviewTests.hash, added: String) throws -> Connector {
        try connectionsTestConnector("drive", #""update":{"manifestHash":"\#(hash)","added":[\#(added)],"removed":["file_delete"]}"#)
    }

    @Test("newer rules are opened only when they are the ones that were listed, line by line")
    func update() async throws {
        let t = try Self()
        let line = #""file_move","file_move: effect \"write\"""#
        await t.model.openReview(try t.updated(added: line))
        let review = try #require(t.model.review)
        #expect(review.new.map(\.title) == ["Move files", "Move files"])
        #expect(review.new.last?.detail == #"effect "write""#)
        #expect(review.gone.map(\.title) == ["Delete files"])
        #expect(!review.isPaused)

        await t.model.openReview(try t.updated(hash: String(repeating: "a", count: 64), added: line))
        #expect(t.model.review == nil)
        await t.model.openReview(try t.updated(added: #""network: GET evil.example.com/ and below""#))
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
                       #"{"code":"unavailable","message":"no reviewed manifest"}"#)
        await t.model.openReview(try connectionsTestConnector(
            "things", #""enabled":false,"drift":{"added":["x"],"removed":[]},"update":{"manifestHash":"\#(Self.hash)","added":["x"],"removed":[]}"#))
        #expect(t.model.notice?.text.hasPrefix("The new rules for Things are not on your Mac yet") == true)
        #expect(t.signer.signCount == 0)
    }

    @Test("what is known without new rules is the names of the tools, in plain words")
    func namesOnly() {
        #expect(ConnectionReview.named(.init(added: ["file_move", "sing"], removed: ["file_delete"]))
            == ["New tools: Move files, sing", "Tools that are gone: Delete files"])
        #expect(ConnectionReview.named(.init(added: [], removed: [])).isEmpty)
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
