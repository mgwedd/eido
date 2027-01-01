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

    @Test("the setup can be finished: a step the owner ticks, then a feature with a setting behind Face ID")
    func setup() async throws {
        let t = try Self()
        let model = SetupModel(session: t.session, feature: nil)
        await model.read()
        #expect(model.title == "1 thing to look at")
        let first = try #require(model.step)
        #expect(first.key == "model/smaller")
        await model.record(first, .done)
        await model.read()
        #expect(model.title == "What eido can do")
        #expect(model.step == nil)
        model.open("alerts")
        #expect(model.step?.key == "alerts/contact")
        let setting = GateActs.Setting(key: "EIDO_PUSH_VAPID_SUBJECT", value: "mailto:sam@example.com")
        #expect(await GateActs(t.session).save([setting], reason: "Save") == .taken)
        await model.read()
        #expect(model.step == nil)
        #expect(model.loader.value?.features.first { $0.id == "alerts" }?.state == .on)
    }

    @Test("health tells what the connections card shows, and a repair takes a problem away")
    func health() async throws {
        let t = try Self()
        let model = HealthModel(session: t.session)
        await model.read()
        #expect(model.title == "3 things need you")
        #expect(model.loader.value?.notes.map(\.id) == ["updates.version/available"])
        #expect(await GateActs(t.session).repair("restart-core", reason: "Restart the reader") == .taken)
        await model.read()
        #expect(model.loader.value?.wrong.map(\.id) == ["gmail.connection/refused", "google-drive.connection/changed"])
        #expect(model.loader.value?.repaired.last?.says == "Restarted the part that reads your mail and files.")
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
