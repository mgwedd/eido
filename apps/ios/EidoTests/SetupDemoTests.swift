import Foundation
import Testing

@testable import Eido

/// The demo's setup, health and update, asked by the same models a real Mac answers.
@MainActor
struct SetupDemoTests {
    private let session: Session

    private init() throws {
        session = try settingsTestSession(DemoServer(), signer: SoftwareSigner(hasKey: true), isDemo: true)
    }

    @Test("the setup can be finished: a setting with Face ID, then a step the owner ticks")
    func setup() async throws {
        let t = try Self()
        let model = SetupModel(session: t.session, feature: nil)
        await model.read()
        #expect(model.title == "2 steps left")
        #expect(model.step?.key == "alerts/sender")
        let setting = GateActs.Setting(key: "EIDO_PUSH_VAPID_SUBJECT", value: "mailto:sam@example.com")
        #expect(await GateActs(t.session).save([setting], reason: "Save") == .taken)
        await model.read()
        let last = try #require(model.step)
        #expect(last.key == "alerts/background")
        await model.record(last, .done)
        await model.read()
        #expect(model.title == "All set")
        #expect(model.step == nil)
    }

    @Test("health tells what the connections card shows, and a repair takes a note away")
    func health() async throws {
        let t = try Self()
        let model = HealthModel(session: t.session)
        await model.read()
        #expect(model.title == "2 things need you")
        #expect(model.loader.value?.notes.map(\.id) == ["updates.version/available", "mac.disk/low"])
        #expect(await GateActs(t.session).repair("clean-old-versions") == .taken)
        await model.read()
        #expect(model.loader.value?.notes.map(\.id) == ["updates.version/available"])
        #expect(model.loader.value?.repaired.first?.says == "Removed old versions of eido.")
        #expect(await HealthProof.read(t.session.gate.api).lines.map(\.state) == [.done, .done])
    }

    @Test("the update can be approved, and then runs")
    func update() async throws {
        let t = try Self()
        let model = t.session.update
        await model.read()
        #expect(model.title == "A newer eido is ready")
        // Installing stays off for a moment after an offer comes on screen.
        #expect(await waitUntil { model.canInstall })
        await model.approve(try #require(model.loader.value?.offer))
        #expect(model.note == nil)
        await model.read()
        guard case .running(let run, _) = model.watch else {
            Issue.record("it runs")
            return
        }
        #expect(run.phase == "getting")
    }

    @Test("the made-up update runs through its parts, is away for a while and ends", arguments: [
        (0, DemoUpdate.Moment.phase("getting")), (9.9, .phase("building")), (12, .phase("stopping")), (13, .away),
        (21.9, .away), (22, .phase("starting")), (26, .over),
    ])
    func moments(seconds: Double, moment: DemoUpdate.Moment) {
        #expect(DemoUpdate.Moment.at(seconds) == moment)
    }
}
