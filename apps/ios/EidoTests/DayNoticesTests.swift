import Foundation
import Testing

@testable import Eido

/// The three things My day says beside the day.
@MainActor
struct DayNoticesTests {
    private let server = FakeDayServer()
    private let defaults: UserDefaults
    private let session: Session

    private init() throws {
        defaults = try #require(UserDefaults(suiteName: "DayNoticesTests.\(UUID().uuidString)"))
        session = try settingsTestSession(server.transport, signer: SoftwareSigner(hasKey: true))
    }

    private func model() -> DayNoticesModel { DayNoticesModel(session: session, memory: DayNoticeMemory(defaults: defaults)) }

    private func access(review: Bool, more: String = "") {
        server.answer("/api/gate/access", """
        {"verified":true,"chosen":false,"review":\(review),"suggestions":[],"hash":"\(String(repeating: "a", count: 64))",
         "rules":{"edition":1,"dial":0,"groups":[],"lines":[]}\(more)}
        """)
    }

    @Test("alerts that were on here and stopped are said, until the owner leaves them off")
    func alerts() throws {
        let t = try Self()
        let model = t.model()
        model.look(.off)
        #expect(!model.haveAlertsStopped, "they were never on")
        model.look(.allowed)
        #expect(!model.isAny)
        let later = t.model()
        later.look(.off)
        #expect(later.haveAlertsStopped)
        later.leaveAlertsOff()
        later.look(.off)
        #expect(!later.isAny)
    }

    @Test("new defaults that wait are said until they are put off, also after a relaunch")
    func review() async throws {
        let t = try Self()
        t.access(review: true)
        let model = t.model()
        await model.access.refresh()
        #expect(model.review == "New defaults for Claude wait for your answer.")
        model.putReviewOff()
        #expect(model.review == nil)
        let later = t.model()
        await later.access.refresh()
        #expect(later.review == nil)
    }

    @Test("defaults for nobody, while no assistant is linked, ask for no answer")
    func nobody() async throws {
        let t = try Self()
        t.access(review: true, more: #","nobody":true"#)
        let model = t.model()
        await model.access.refresh()
        #expect(model.review == nil)
        #expect(model.access.value?.sheet?.offers.isEmpty == false, "they can still be looked at")
    }

    @Test("what an update stopped is said in place of the defaults")
    func stopped() async throws {
        let t = try Self()
        t.access(review: true, more: #","stopped":["questions","replies"]"#)
        let model = t.model()
        await model.access.refresh()
        #expect(model.review == "Claude can\u{2019}t ask eido questions or see who is owed a reply until you let it.")
        t.access(review: false)
        await model.access.refresh()
        #expect(!model.isAny)
    }

    @Test("a written-down password is said until it was seen, and a failed answer keeps it")
    func password() async throws {
        let t = try Self()
        let path = "/api/core/password-notice"
        t.server.answer(path, #"{"off":false,"count":3,"items":[{"documentId":"d-1","source":"gmail","title":"Wifi"}]}"#)
        let model = t.model()
        await model.passwords.loader.refresh()
        #expect(model.password?.title == "A password is written down in 3 items")
        t.server.answer(path, "{}", status: 503)
        await model.passwords.answer(.seen)
        #expect(model.passwords.didFail)
        #expect(model.password != nil)
        t.server.answer(path, #"{"off":false,"count":0,"items":[]}"#)
        await model.passwords.answer(.seen)
        #expect(!model.passwords.didFail)
        #expect(!model.isAny)
        #expect(t.server.asked == ["GET \(path)", "POST \(path)", "POST \(path)"])
    }

    @Test("a notice that can't be read says nothing")
    func unread() async throws {
        let t = try Self()
        let model = t.model()
        await model.access.refresh()
        await model.passwords.loader.refresh()
        #expect(!model.isAny)
    }
}
