import Foundation
import Testing

@testable import Eido

/// The demo goes through the same models and checks as a real Mac, so a card that works there works
/// for someone without one.
@MainActor
struct SettingsDemoTests {
    private let session: Session

    private init() throws {
        session = try settingsTestSession(DemoServer(), signer: SoftwareSigner(hasKey: true), isDemo: true)
    }

    @Test("Gmail needs a sign-in and Drive a review, and both work after them")
    func connections() async throws {
        let t = try Self()
        let model = ConnectionsModel(session: t.session, connector: nil)
        await model.loader.refresh()
        let before = try #require(model.loader.value)
        #expect(before.map.nodes.prefix(2).map(\.id) == ["gmail", "drive"])
        #expect(before.map.unconnected.map(\.id) == ["messages"])

        #expect(await model.signIn(.gmail) == nil, "the demo opens no page")
        await model.openReview(try #require(before.settings.connector("drive")))
        // The tools are the same: what one of them may do is not.
        #expect(model.review?.new.map(\.detail) == [#"defaultTier "approval""#])
        #expect(model.review?.gone.map(\.detail) == [#"defaultTier "forbidden""#])
        #expect(model.review?.isPaused == true)
        await model.allow()
        await model.loader.refresh()
        #expect(model.loader.value?.map.title == "Every connection works")
        await model.connect("things")
        #expect(model.notice?.text == "Things is connected.")
    }

    @Test("the demo puts Drive's new rules up only for the change that was listed, as the real gate does")
    func repinNamesTheRules() async throws {
        let t = try Self()
        let api = t.session.gate.api, path = ConnectionReview.path("drive")
        await #expect(throws: APIError.http(status: 400, code: "invalid_request")) {
            let _: PreparedControl = try await api.post(path, body: NoFields())
        }
        await #expect(throws: APIError.http(status: 409, code: "stale")) {
            let _: PreparedControl = try await api.post(path, body: ["manifestHash": String(repeating: "a", count: 64)])
        }
    }

    @Test("the owner's card names the account that sends")
    func sendsFrom() async throws {
        let t = try Self()
        let you = YouModel(session: t.session)
        await you.loader.refresh()
        #expect(you.loader.value?.sendsFrom?.map(\.title) == ["studio@example.com"])
    }

    @Test("a device can be removed, a code made and the recovery stopped")
    func devices() async throws {
        let t = try Self()
        let devices = DevicesModel(session: t.session)
        await devices.loader.refresh()
        let keys = try #require(devices.loader.value)
        #expect(keys.filter(\.current).count == 1)
        let other = try #require(keys.first { !$0.current && $0.canBeRemoved(among: keys) })
        #expect(await devices.remove(other))
        #expect(devices.loader.value?.first { $0.id == other.id }?.isRemoved == true)
        await devices.makeCode()
        #expect(devices.code != nil)

        let recovery = RecoveryModel(session: t.session)
        await recovery.loader.refresh()
        #expect(recovery.loader.value?.window != nil)
        await recovery.cancel()
        #expect(recovery.newKey != nil)
        await recovery.loader.refresh()
        #expect(recovery.loader.value == RecoveryModel.State(window: nil))
    }

    @Test("the profile and the businesses are read, and an edit is kept")
    func you() async throws {
        let t = try Self()
        let model = YouModel(session: t.session)
        await model.loader.refresh()
        let page = try #require(model.loader.value)
        let studio = try #require(page.businesses.last)
        #expect(await !model.remove(studio), "its account still uses it")
        #expect(model.failure == "Not removed. Still used by its accounts.")
        #expect(await model.save(name: "Sam Reyes", zone: "UTC", signOff: ""))
        await model.loader.refresh()
        #expect(model.loader.value?.profile?.displayName == "Sam Reyes")
        #expect(model.loader.value?.profile?.addresses.count == 2)
    }

    @Test("the demo's Mac can send alerts")
    func alerts() async throws {
        let t = try Self()
        #expect(await AlertSender.read(t.session.gate.api) == .ready)
    }
}
