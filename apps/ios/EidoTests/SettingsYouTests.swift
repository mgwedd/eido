import Foundation
import Testing

@testable import Eido

/// The owner's card: what may be typed, and what is sent to core.
@MainActor
struct SettingsYouTests {
    private static let profile = OwnerProfile(
        displayName: "Sam", timezone: "UTC", signature: "Sam",
        addresses: [.init(address: "sam@example.com", label: "home"), .init(address: "studio@example.com", label: "")])
    private static let saved = """
    {"displayName":"Sam","timezone":"UTC","signature":"","addresses":[],"updatedAt":"2026-10-01T09:00:00Z"}
    """
    private static let home = Business(id: "home-id", kind: "personal", name: "Home", tag: "Home")

    private let gate: SettingsTestGate
    private let model: YouModel
    private let refused: Counter

    private init() throws {
        let signer = SoftwareSigner(hasKey: true)
        gate = try SettingsTestGate(signer: signer)
        let counter = Counter()
        refused = counter
        model = YouModel(session: try settingsTestSession(gate.transport, signer: signer, refused: {
            counter.increment()
            return true
        }))
    }

    /// The bodies of the changes that were sent, in order: `PATCH /api/core/profile {...}`.
    private var sent: [String] {
        gate.transport.requests.filter { $0.httpMethod != "GET" }.map { request in
            let query = request.url?.query().map { "?\($0)" } ?? ""
            let body = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            return "\(request.httpMethod ?? "") \(request.url?.path ?? "")\(query)\(body.map { " \(CanonicalJSON.text($0))" } ?? "")"
        }
    }

    @Test("an address is one address, and not one that is listed already", arguments: [
        ("kai@example.org", true), (" kai@example.org ", true), ("kai", false), ("kai@example", false),
        ("Kai <kai@example.org>", false), ("kai@ex ample.org", false), ("a@b@example.org", false), ("SAM@example.com", false),
    ])
    func addresses(typed: String, isFine: Bool) {
        #expect(YouText.problems(address: typed, others: ["sam@example.com"]).isEmpty == isFine)
    }

    @Test("a tag fits in front of a title", arguments: [
        ("Studio", true), (String(repeating: "t", count: 24), true), (String(repeating: "t", count: 25), false),
        ("[Studio]", false), ("  ", false),
    ])
    func tags(tag: String, isFine: Bool) {
        #expect((YouText.problems(businessName: "Studio", tag: tag)[.tag] == nil) == isFine)
    }

    @Test("what can't be saved is said at its field and never sent")
    func notSent() async throws {
        let t = try Self()
        #expect(await !t.model.save(name: "  ", zone: "UTC", signOff: String(repeating: "x", count: 2001)))
        #expect(t.model.problems == [.name: "Enter a name.", .signOff: "Keep the sign-off under 2000 characters."])
        #expect(t.sent.isEmpty)
    }

    @Test("email is sent from each mail connection that is on and signed in", arguments: [
        (#"{"name":"gmail","enabled":true,"accountEmail":"sam@example.com"}"#, "true",
         ["sam@example.com: Sends your email with Gmail"]),
        (#"{"name":"gmail","enabled":true,"accountEmail":"sam@example.com"}"#, "false", []),
        (#"{"name":"proton-mail","enabled":true,"update":{"manifestHash":"h","added":[],"removed":[]}}"#, "false",
         ["Proton Mail: Proton Mail waits for you before it can send"]),
        (#"{"name":"proton-mail","enabled":false},{"name":"drive","enabled":true}"#, "true", []),
    ] as [(String, String, [String])])
    func sendsFrom(rows: String, googleIsSignedIn: String, lines: [String]) async throws {
        let t = try Self()
        t.reads()
        let connectors = rows.replacingOccurrences(of: #""enabled""#, with: #""health":"healthy","enabled""#)
        t.gate.answers("GET /api/gate/connector-settings", """
        {"connectors":[\(connectors)],"googleTargets":{"gmail":{"clientIdConfigured":true,"credentialStored":\(googleIsSignedIn)}}}
        """)
        await t.model.loader.refresh()
        #expect(t.model.loader.value?.sendsFrom?.map { "\($0.title): \($0.detail)" } == lines)
    }

    @Test("a card whose connections can't be read still shows the rest")
    func connectionsUnread() async throws {
        let t = try Self()
        t.reads()
        t.gate.answers("GET /api/gate/connector-settings", 503, #"{"code":"unavailable","message":"No."}"#)
        await t.model.loader.refresh()
        #expect(t.model.loader.value?.profile?.displayName == "Sam")
        #expect(t.model.loader.value?.sendsFrom == nil)
    }

    /// Core answers what the card can't do without.
    private func reads() {
        gate.answers("GET /api/core/profile", #"{"profile":\#(Self.saved)}"#)
        gate.answers("GET /api/core/entities", #"{"entities":[]}"#)
        gate.answers("GET /api/core/entity-assignments", #"{"assignments":[]}"#)
    }

    @Test("changing one address keeps the others and its label")
    func changesAddress() async throws {
        let t = try Self()
        t.gate.answers("PATCH /api/core/profile", Self.saved)
        #expect(await t.model.save(address: "new@example.com", at: 0, in: Self.profile))
        #expect(t.sent == [
            #"PATCH /api/core/profile {"addresses":[{"address":"new@example.com","label":"home"},{"address":"studio@example.com","label":""}]}"#
        ])
    }

    @Test("a new business is created once, then its accounts move, and a second try edits it")
    func createsBusiness() async throws {
        let t = try Self()
        let loose = OwnedAccount(connector: "gmail", accountRef: "sam+a@example.com", label: "Gmail", businessId: nil)
        let page = OwnerPage(
            profile: nil, businesses: [], accounts: [loose], accountsAreKnown: true, defaultBusiness: nil, sendsFrom: nil)
        t.gate.answers("POST /api/core/entities", 201, #"{"id":"new-id","kind":"company","name":"Studio","tag":"St","createdAt":"x"}"#)
        t.gate.answers("PUT /api/core/entity-assignments", 500, #"{"error":{"code":"internal","message":"No."}}"#)
        var draft = YouModel.BusinessDraft(kind: .company, name: " Studio ", tag: "St", accounts: [loose.id])
        let made = Ids()
        #expect(await !t.model.save(draft, on: page, created: { made.ids.append($0) }))
        #expect(made.ids == ["new-id"])
        #expect(t.sent == [
            #"POST /api/core/entities {"kind":"company","name":"Studio","tag":"St"}"#,
            #"PUT /api/core/entity-assignments {"accountRef":"sam+a@example.com","connector":"gmail","entityId":"new-id"}"#,
        ])
        draft.id = "new-id"
        t.gate.answers("PATCH /api/core/entities/new-id", #"{"id":"new-id","kind":"company","name":"Studio","tag":"St","createdAt":"x"}"#)
        _ = await t.model.save(draft, on: page, created: { made.ids.append($0) })
        #expect(made.ids == ["new-id"])
        #expect(t.sent.filter { $0.hasPrefix("POST") }.count == 1)
    }

    @MainActor private final class Ids { var ids: [String] = [] }

    @Test("an account taken off names itself so that nothing in it can change the request")
    func takesOff() async throws {
        let t = try Self()
        let account = OwnedAccount(connector: "gmail", accountRef: "sam+a&b@example.com", label: "Gmail", businessId: "home-id")
        let page = OwnerPage(
            profile: nil, businesses: [Self.home], accounts: [account], accountsAreKnown: true, defaultBusiness: nil, sendsFrom: nil)
        // It was taken off elsewhere meanwhile, which is what was wanted.
        t.gate.answers("DELETE /api/core/entity-assignments", 404, #"{"error":{"code":"not_found","message":"No."}}"#)
        let draft = YouModel.BusinessDraft(id: "home-id", name: "Home", tag: "Home")
        #expect(await t.model.save(draft, on: page, created: { _ in }))
        #expect(t.sent == ["DELETE /api/core/entity-assignments?connector=gmail&accountRef=sam%2Ba%26b%40example.com"])
    }

    @Test("a business that is still used says by what")
    func inUse() async throws {
        let t = try Self()
        t.gate.answers("DELETE /api/core/entities/home-id", 409, #"{"error":{"code":"entity_in_use","message":"No.","referencedBy":["documents","entity_assignments"]}}"#)
        #expect(await !t.model.remove(Self.home))
        #expect(t.model.failure == "Not removed. Still used by documents and its accounts.")
    }

    @Test("clearing the default sends null, not nothing")
    func clearsDefault() async throws {
        let t = try Self()
        t.gate.answers("PUT /api/core/default-entity", #"{"entityId":null}"#)
        await t.model.setDefault(nil)
        #expect(t.sent == [#"PUT /api/core/default-entity {"entityId":null}"#])
        #expect(t.model.failure == nil)
    }

    @Test("a tag core turned down is said at the tag, and an ended session is checked")
    func coreRefuses() async throws {
        let t = try Self()
        t.gate.answers("POST /api/core/entities", 409, #"{"error":{"code":"duplicate_tag","message":"No."}}"#)
        let page = OwnerPage(profile: nil, businesses: [], accounts: [], accountsAreKnown: true, defaultBusiness: nil, sendsFrom: nil)
        let draft = YouModel.BusinessDraft(name: "Studio", tag: "St")
        #expect(await !t.model.save(draft, on: page, created: { _ in }))
        #expect(t.model.problems == [.tag: "Another business uses this tag."])
        #expect(t.model.failure == nil)

        t.gate.answers("POST /api/core/entities", 401, "{}")
        #expect(await !t.model.save(draft, on: page, created: { _ in }))
        #expect(t.refused.value == 1)
    }

    @Test("a change that got no answer is not called unsaved")
    func noAnswer() async throws {
        let t = try Self()
        t.gate.answers("PATCH /api/core/profile") { _ in throw URLError(.networkConnectionLost) }
        #expect(await !t.model.save(name: "Sam", zone: "UTC", signOff: ""))
        #expect(t.model.failure == "No answer came back, so it is not known whether this was saved.")
    }

    @Test("a change that failed on the Mac's side is not called unsaved either, and a refused one is")
    func failedAnswer() async throws {
        let t = try Self()
        t.gate.answers("PATCH /api/core/profile", 500, #"{"error":{"code":"internal","message":"No."}}"#)
        #expect(await !t.model.save(name: "Sam", zone: "UTC", signOff: ""))
        #expect(t.model.failure == "No answer came back, so it is not known whether this was saved.")
        t.gate.answers("PATCH /api/core/profile", 409, #"{"error":{"code":"conflict","message":"No."}}"#)
        #expect(await !t.model.save(name: "Sam", zone: "UTC", signOff: ""))
        #expect(t.model.failure == "Not saved. Try again.")
    }

    @Test("an account whose connection no longer reports it can still be taken off its business")
    func forgottenAccount() {
        let accounts = OwnedAccount.all(
            reported: [ReportedAccount(connector: "gmail", accountRef: "a@example.com", label: "Gmail")],
            assigned: [
                AccountAssignment(connector: "gmail", accountRef: "a@example.com", entityId: "1"),
                AccountAssignment(connector: "proton-mail", accountRef: "b@example.com", entityId: "2"),
            ])
        #expect(accounts.map(\.accountRef) == ["a@example.com", "b@example.com"])
        #expect(accounts.map(\.businessId) == ["1", "2"])
    }
}
