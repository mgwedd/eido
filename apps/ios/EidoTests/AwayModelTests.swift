import Foundation
import Testing
import UIKit

@testable import Eido

/// The copy in place of a Mac that does not answer, and the way back.
@MainActor
struct AwayModelTests {
    private let phone: PocketPhone
    private let model: AppModel
    private let away: AwayModel

    /// An iPhone that is set up, with a copy that holds one email.
    init() async throws {
        let phone = try PocketPhone()
        try await phone.turnOn([PocketSyncTests.december], waiting: [PocketMac.Proposal(id: "i-1")])
        model = AppModel(dependencies: AppDependencies(
            transport: phone.mac, signer: phone.signer,
            store: MemorySettings(origin: ServerOrigin(parsing: PocketMac.origin), isEnrolled: true),
            now: { [clock = phone.clock] in clock.now }, forgetSession: { _ in [:] },
            makeRecognizer: { FakeRecognizer() }, makeSynthesizer: { FakeSynthesizer() }))
        away = AwayModel(model: model, pocket: phone.pocket)
        self.phone = phone
    }

    @Test("a Mac out of reach: one Face ID opens the copy, and the app is back by itself once the Mac is")
    func thereAndBack() async throws {
        phone.mac.set(.offline)
        await model.start()
        #expect(model.lockNotice == .offline)
        #expect(away.canStandIn)
        await away.open(.macIsAway)
        #expect(away.isOpen)
        #expect(phone.pocket.library != nil)
        await away.look()
        away.goBackIfFree()
        #expect(away.isOpen)
        #expect(away.mac == .away)

        phone.mac.set(.usual)
        await away.look()
        #expect(away.mac == .open)
        away.goBackIfFree()
        #expect(!away.isOpen)
        #expect(phone.pocket.library == nil)
        #expect(model.session != nil)
    }

    @Test("whoever reads, searches or writes stays where they are until they are done", arguments: ["page", "search", "writing"])
    func inTheMiddle(of what: String) async throws {
        phone.mac.set(.offline)
        await model.start()
        await away.open(.macIsAway)
        switch what {
        case "page": away.path = [.area(.email)]
        case "search": away.search = "tap"
        default: away.writing = AwayWriting(.todo)
        }
        phone.mac.set(.usual)
        await away.look()
        away.goBackIfFree()
        #expect(away.isOpen)
        #expect(away.mac == .open)
        away.path = []
        away.search = ""
        away.writing = nil
        away.goBackIfFree()
        #expect(!away.isOpen)
    }

    @Test("a Mac that is back and wants a new sign-in leaves the copy open")
    func sessionOver() async throws {
        phone.mac.set(.offline)
        await model.start()
        await away.open(.macIsAway)
        phone.mac.endSession()
        phone.mac.set(.usual)
        await away.look()
        away.goBackIfFree()
        #expect(away.mac == .locked)
        #expect(away.isOpen)
        #expect(!away.isMacThere)
        #expect(phone.pocket.library != nil)
    }

    @Test("a Face ID that was turned away opens nothing, and says so")
    func turnedAway() async throws {
        phone.key.failNextUnlock(with: .cancelled)
        await away.open(.macIsAway)
        #expect(!away.isOpen)
        #expect(away.trouble == PocketWords.trouble(DeviceKeyError.cancelled))
        // Asked for by the owner it is there at once, to try again on.
        phone.key.failNextUnlock(with: .biometryFailed)
        await away.open(.asked, search: "tap")
        #expect(away.isOpen)
        #expect(phone.pocket.library == nil)
        #expect(away.search == "tap")
        await away.unlock()
        #expect(phone.pocket.library != nil)
        #expect(away.trouble == nil)
    }

    @Test("after a look at another app the copy is closed, and the way back is open all the same")
    func closedMeanwhile() async throws {
        phone.mac.set(.offline)
        await model.start()
        await away.open(.macIsAway)
        away.path = [.area(.email)]
        phone.pocket.close()
        #expect(away.isOpen)
        phone.mac.set(.usual)
        await away.look()
        away.goBackIfFree()
        #expect(!away.isOpen)
    }

    @Test("an open outbox goes out when the Mac comes back, and stays open to say what became of it")
    func sends() async throws {
        phone.mac.set(.offline)
        await model.start()
        await away.open(.macIsAway)
        try await phone.pocket.outbox.add(.todo(PocketDraft.Todo(title: "Buy filters")))
        try await phone.pocket.outbox.open()
        phone.mac.set(.usual)
        await away.look()
        away.goBackIfFree()
        #expect(phone.mac.draftIds.count == 1)
        #expect(phone.pocket.outbox.isOpen)
        guard case .proposed? = phone.pocket.outbox.entries.first?.state else {
            Issue.record("it was not sent")
            return
        }
        // Closed with no session, it goes with the copy.
        phone.mac.endSession()
        await model.refreshSession()
        #expect(model.session == nil)
        await away.open(.asked)
        away.close()
        #expect(!phone.pocket.outbox.isOpen)
    }

    @Test("the chat hears of one thing at a time")
    func news() async throws {
        let pocket = phone.pocket
        #expect(PocketNews.of(pocket, isOffline: false) == nil)
        #expect(PocketNews.of(pocket, isOffline: true) == .away)
        // The last meeting left it open, since it was empty. It closes with the app.
        pocket.close()
        try await pocket.outbox.add(.todo(PocketDraft.Todo(title: "Buy filters")))
        // While the Mac is away nothing can be sent.
        #expect(PocketNews.of(pocket, isOffline: true) == .away)
        #expect(PocketNews.of(pocket, isOffline: false) == .unsent(1))
        try await pocket.outbox.open()
        #expect(PocketNews.of(pocket, isOffline: false) == nil)
        phone.mac.answerDrafts { id in (200, #"{"id":"\#(id)","status":"refused","reason":"no_calendar"}"#) }
        await pocket.sendOutbox(phone.session)
        #expect(PocketNews.of(pocket, isOffline: false) == .needsLook)
        phone.draftKey.changeFace()
        pocket.outbox.look()
        #expect(PocketNews.of(pocket, isOffline: false) == .lost)
        // One that is too old can't stand in for the Mac.
        phone.clock.move(by: 40 * 86_400)
        #expect(PocketNews.of(pocket, isOffline: true) == nil)
        #expect(!away.canStandIn)
    }

    @Test("a search from a shortcut waits until the app has made its parts, and then opens at it")
    func shortcut() async throws {
        let door = AwayDoor()
        door.search(" kitchen tap ")
        #expect(!away.isOpen)
        door.away = away
        #expect(await waitUntil { phone.pocket.library != nil })
        #expect(away.reason == .asked)
        #expect(away.search == "kitchen tap")
        #expect(SearchCopyIntent.openAppWhenRun)
    }

    @Test("the copy's window stands over the app and goes again, and the cover offers it only while it waits")
    func window() async throws {
        #expect(await waitUntil { !UIApplication.shared.connectedScenes.isEmpty })
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let anchor = AwayAnchor()
        let made = UIViewController()
        anchor.make = { made }
        window.addSubview(anchor)
        anchor.isUp = true
        #expect(anchor.isShowing)
        let shown = try #require(made.view.window)
        #expect(shown.windowLevel > window.windowLevel)
        // Never see-through: a session that waits for the gate can be under it.
        #expect(shown.alpha == 1)
        #expect(shown.backgroundColor?.cgColor.alpha == 1)
        #expect(shown.accessibilityViewIsModal)
        #expect(window.accessibilityElementsHidden)
        anchor.isUp = false
        #expect(!anchor.isShowing)
        #expect(!window.accessibilityElementsHidden)
    }
}
