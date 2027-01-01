import Foundation
import Testing

@testable import Eido

struct EditChoicesTests {
    private func load(_ source: EditField.Source, _ body: String, status: Int = 200) async throws -> (EditChoices, [String]) {
        let transport = FakeTransport { _ in (status, Data(body.utf8)) }
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        let choices = try await EditChoices.load(source, from: APIClient(origin: origin, transport: transport))
        return (choices, transport.requests.map { "\($0.url?.path ?? "")?\($0.url?.query(percentEncoded: true) ?? "")" })
    }

    private func pairs(_ options: [EditChoices.Option]) -> [String] { options.map { "\($0.value): \($0.label)" } }

    private static let targets = #"""
    {"calendars":[{"id":"cal-home","title":"Home"}],"reminderLists":[{"id":"list-errands","title":"Errands"}]}
    """#

    @Test("calendars and reminder lists come from the Mac, each in its own picker")
    func appleTargets() async throws {
        let (calendars, asked) = try await load(.calendars, Self.targets)
        #expect(pairs(calendars.options) == ["cal-home: Home"])
        #expect(asked == ["/api/core/apple/targets?"])
        #expect(pairs(try await load(.reminderLists, Self.targets).0.options) == ["list-errands: Errands"])
    }

    @Test("folders come after the top level, for the file's own root only")
    func folders() async throws {
        let (listing, asked) = try await load(.folders(root: "my notes&more"), #"{"folders":["archive"],"truncated":true}"#)
        #expect(pairs(listing.options) == [": Top level", "archive: archive"])
        #expect(listing.isPartial)
        #expect(asked == ["/api/core/files/folders?root=my%20notes%26more"])
    }

    @Test("only a mail account that is on, set up and has a known address can send")
    func accounts() async throws {
        let (accounts, _) = try await load(.mailAccounts, #"""
        {"connectors":[
        {"name":"gmail","enabled":true,"accountEmail":"owner@Example.invalid"},
        {"name":"drive","enabled":true,"accountEmail":"owner@example.invalid"},
        {"name":"gmail","enabled":false,"accountEmail":"off@example.invalid"},
        {"name":"proton-mail","enabled":true},
        {"name":"proton-mail","enabled":true,"accountEmail":"new@example.invalid","update":{"added":[],"removed":[]}}]}
        """#)
        #expect(pairs(accounts.options) == ["gmail:owner@example.invalid: owner@example.invalid (Gmail)"])
    }

    @Test("a list the Mac did not send is a failed read, not an empty one")
    func missingList() async {
        await #expect(throws: APIError.invalidResponse) { _ = try await load(.reminderLists, #"{"calendars":[]}"#) }
    }

    @Test("the current value stays a choice when it is not listed")
    func current() throws {
        let payload = try editJSON(#"{"kind":"apple.reminder_create","args":{"listId":"list-old","title":"Call"}}"#)
        let field = try #require(EditForm.fields(of: payload, in: .gmt).first { $0.key == "listId" })
        let listed = EditChoices(options: [.init(value: "list-new", label: "New")])
        #expect(pairs(EditChoices.shown(for: field, listed)) == ["list-old: The one it has now", "list-new: New"])
        #expect(pairs(EditChoices.shown(for: field, nil)) == ["list-old: The one it has now"])
        let both = EditChoices(options: [.init(value: "list-new", label: "New"), .init(value: "list-old", label: "Old")])
        #expect(pairs(EditChoices.shown(for: field, both)) == ["list-new: New", "list-old: Old"])
    }
}
