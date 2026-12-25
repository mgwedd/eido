import Foundation
import Testing

@testable import Eido

/// The demo's copy: a whole one, on made-up data, with a Mac that can go out of reach.
@MainActor
struct AwayDemoTests {
    private let model: AppModel
    private let away: AwayModel
    private let session: Session
    private let phone: DemoIPhone

    init() async throws {
        let own = try PocketPhone()
        model = AppModel(dependencies: AppDependencies(
            transport: own.mac, signer: SoftwareSigner(), store: MemorySettings(), now: { Date() }, forgetSession: { _ in [:] },
            makeRecognizer: { FakeRecognizer() }, makeSynthesizer: { FakeSynthesizer() }))
        away = AwayModel(model: model, pocket: own.pocket)
        await model.start()
        model.openDemo()
        session = try #require(model.session)
        phone = try #require(model.demo)
        let pocket = phone.pocket
        #expect(await waitUntil({ pocket.standing == .on && pocket.missing == 0 && !pocket.isBusy }, timeout: .seconds(60)))
    }

    @Test("it is there from the start, and holds something of every part, each of which can be read")
    func whole() async throws {
        await away.open(.macIsAway)
        #expect(away.isOpen)
        let library = try #require(phone.pocket.library)
        #expect(Set(library.contents.areas.map(\.area)) == Set(PocketWords.areas))
        #expect(library.contents.builtAt != nil)
        for area in PocketWords.areas {
            var rows: [PocketRow] = []
            for month in library.months(of: area) {
                let found = try await library.rows(of: area, in: month.month)
                #expect(found.missing == 0)
                rows += found.rows
            }
            #expect(!rows.isEmpty, "\(area.rawValue)")
            for row in rows { #expect(!AwayRowWords(row).title.isEmpty) }
        }
        #expect(try await !library.openTodos().rows.isEmpty)
        // A conversation has more than one part, and something stays on the Mac.
        let mail = try #require(try await library.item(.email, source: nil, ref: "demo-mail-workshop"))
        var parts: [PocketItem] = []
        for try await more in library.thread(of: mail.row) { parts = AwayTalkOrder.merged(parts, with: more) }
        #expect(parts.count == 3)
        let clinic = try #require(try await library.item(.email, source: nil, ref: "demo-mail-clinic"))
        #expect(clinic.body == nil)
        #expect(PocketWords.stays(clinic.row) != nil)
        let search = AwaySearch()
        await search.run("cover", areas: nil, in: library)
        #expect(Set(search.hits.map(\.row.area)).count > 1)
    }

    @Test("all that waits in it can be decided here")
    func waiting() async throws {
        await away.open(.macIsAway)
        let list = try #require(try await phone.pocket.library?.waiting())
        #expect(list.items.count == 5)
        #expect(list.onMac == 1)
        for item in list.items {
            let decision = AwayDecision(item, pocket: phone.pocket, pause: .zero)
            #expect(decision.isWhole, "\(item.kind)")
            #expect(decision.limit == nil, "\(item.kind)")
        }
    }

    @Test("what is written and approved with its Mac away is done once that is back, and the app is as it was")
    func thereAndBack() async throws {
        await away.open(.macIsAway)
        #expect(!phone.server.isReachable)
        let list = try #require(try await phone.pocket.library?.waiting())
        let email = try #require(list.items.first { $0.kind.hasPrefix("email.") })
        let decision = AwayDecision(email, pocket: phone.pocket, pause: .zero)
        await decision.approve()
        #expect(decision.step == .approved)
        let writing = AwayWriting(.todo)
        writing.title = "Buy filters"
        #expect(await writing.keep(in: phone.pocket))
        try await phone.pocket.outbox.open()
        await away.look()
        #expect(phone.pocket.outbox.entries.allSatisfy { $0.state == .kept })

        await away.bringBack()
        #expect(!away.isOpen)
        #expect(phone.server.isReachable)
        #expect(model.session === session)
        let states = phone.pocket.outbox.entries.map(\.state)
        #expect(states.contains(.done(execution: "executed")))
        let proposed = states.contains { if case .proposed = $0 { true } else { false } }
        #expect(proposed)
        #expect(phone.pocket.outbox.pending == 0)
        await session.waiting.refresh()
        #expect(session.waiting.problem == nil)
    }

    @Test("it can be turned off and asked for again, as a real one is")
    func askAgain() async throws {
        let pocket = phone.pocket
        try await pocket.turnOff(session)
        #expect(pocket.standing == .off(end: .turnedOffHere))
        await pocket.endSeen()
        try await pocket.ask(session)
        #expect(pocket.standing == .asked)
        // Its owner takes a moment to walk to the Mac.
        let start = ContinuousClock.now
        while pocket.standing == .asked, ContinuousClock.now - start < .seconds(60) {
            try await Task.sleep(for: .milliseconds(500))
            await pocket.meet(session)
        }
        #expect(pocket.standing == .offered)
        try await pocket.accept()
        #expect(pocket.standing == .on)
    }

    @Test("leaving the demo takes its copy with it, and the iPhone's own was never touched")
    func leave() async throws {
        let folder = phone.pocket.store.folder
        #expect(FileManager.default.fileExists(atPath: folder.path))
        #expect(away.isDemo)
        await model.lockNow()
        #expect(model.demo == nil)
        #expect(!FileManager.default.fileExists(atPath: folder.path))
        #expect(!away.isDemo)
        #expect(!away.canStandIn)
        #expect(away.pocket.record == PocketRecord())
    }
}
