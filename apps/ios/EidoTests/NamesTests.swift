import Foundation
import Testing

@testable import Eido

/// Real names that always show, the stand-ins the others have, and the AI models in the rules.
@MainActor
struct NamesTests {
    private static let dana = "dana@yard.example"

    private static func book(groups: [AccessGroup] = [], lines: [AccessLine] = []) -> AccessBook {
        AccessBook(edition: 2, dial: 3, groups: groups, lines: lines)
    }

    @Test("showing a name is told for Claude as more, and takes a signature")
    func showing() throws {
        let before = Self.book()
        let after = try #require(before.showingName("Dana Whitlock", at: "Dana@Yard.example "))
        let group = try #require(after.shownNames.first)
        #expect(group.match == [Self.dana])
        #expect(group.id == "shown-dana-whitlock")
        let comparison = AccessComparison(from: before, to: after)
        #expect(comparison.opens)
        let rows = AccessRows.of(comparison.changes, from: before, to: after)
        #expect(rows.map(\.text) == ["their real name always shows, everywhere"])
        #expect(rows.map(\.pair.party) == ["claude"])
        #expect(rows.map(\.isWider) == [true])
        #expect(after.showingName("Dana Whitlock", at: Self.dana) == nil)
    }

    @Test("hiding a name again takes a press, and a group made for it goes")
    func hiding() throws {
        let shown = try #require(Self.book().showingName("Dana Whitlock", at: Self.dana))
        let hidden = shown.hidingName(try #require(shown.shownNames.first))
        #expect(hidden == Self.book())
        let comparison = AccessComparison(from: shown, to: hidden)
        #expect(!comparison.opens)
        #expect(AccessRows.of(comparison.changes, from: shown, to: hidden).map(\.text)
            == ["their real name no longer always shows"])
    }

    @Test("a group the owner drew stays when its name is hidden again")
    func kept() {
        let drawn = AccessGroup(
            id: "dana", kind: .person, name: "Dana", match: [Self.dana], about: "", areas: [], showName: true)
        #expect(Self.book(groups: [drawn]).hidingName(drawn).groups.map(\.showName) == [false])
    }

    @Test("a company's domain is not added from the phone")
    func domain() {
        #expect(Self.book().showingName("The yard", at: "yard.example") == nil)
    }

    @Test("rules with a shown name and a time to ask a model are read back as they were")
    func decoded() throws {
        let book = Self.book(
            groups: [AccessGroup(id: "d", kind: .person, name: "D", match: [Self.dana], about: "", areas: [], showName: true)],
            lines: [AccessLine(party: "openai", thing: "area:email", see: 45, hide: [.numbers], when: .first)])
        #expect(AccessBook(book.json) == book)
    }

    @Test("a model's rule says when it is asked, and asking it sooner takes a signature")
    func asked() {
        let before = Self.book(lines: [AccessLine(party: "openai", thing: "area:email", see: 45, hide: [.numbers])])
        let pair = AccessPair(thing: "area:email", party: "openai")
        let after = before.asking(.only, for: pair, in: .email)
        #expect(after.line(pair)?.when == .only)
        #expect(after.line(pair)?.act == nil)
        #expect(AccessComparison(from: before, to: after).opens)
        #expect(!AccessComparison(from: after, to: before).opens)
        #expect(after.sentence(pair, in: .email).map(\.text).joined().hasSuffix(", and eido asks it in place of my Mac."))
    }

    @Test("a model is drawn once it gets something or its rule is open")
    func drawn() {
        let models = { (book: AccessBook, opened: String?) in
            AccessParties<Never>.drawn(book, opened: opened).filter(\.isModel).map(\.id)
        }
        #expect(models(Self.book(), nil) == [])
        #expect(models(Self.book(), "gemini") == ["gemini"])
        #expect(models(Self.book(lines: [AccessLine(party: "lumo", thing: "area:docs", see: 0, hide: [])]), nil) == ["lumo"])
    }

    @Test("the stand-ins are searched for, and starting over takes the answer of the reset")
    func standIns() async throws {
        let signer = SoftwareSigner(hasKey: true)
        let gate = try SettingsTestGate(signer: signer)
        gate.answers("POST /api/gate/stand-ins/find") { body in
            let name = body["find"] as? String ?? "everyone"
            return (200, #"{"readable":true,"more":false,"people":[{"party":"claude","standIn":"[Person KQR26]","name":"\#(name)"}]}"#)
        }
        gate.answers("POST /api/gate/stand-ins/reset", #"{"readable":true,"more":false,"people":[]}"#)
        let session = Session(
            origin: try #require(ServerOrigin(parsing: SettingsTestGate.origin)), transport: gate.transport, signer: signer,
            isDemo: false, recognizer: FakeRecognizer(), synthesizer: FakeSynthesizer(), outsideSaid: [:],
            keepOutside: { _ in }, refused: { true })
        let model = NamesModel(session: session)
        await model.find("  Dana ")
        #expect(model.standIns.value?.people.map(\.name) == ["Dana"])
        await model.startOver()
        #expect(model.standIns.value?.people == [])
        #expect(model.failure == nil)
    }
}

struct OutsideQuestionRowTests {
    @Test("a question to a model outside eido is the owner's, whoever wrote the row")
    func actor() throws {
        let row = try JSONDecoder().decode(ActivityEntry.self, from: Data(
            #"{"seq":1,"ts":"2030-01-09T10:00:00.000Z","displayActor":"gate","action":"inference.remote","target":"openai","detailHash":"a","hash":"b","undo":"none"}"#
                .utf8))
        #expect(row.actor == .you)
    }
}
