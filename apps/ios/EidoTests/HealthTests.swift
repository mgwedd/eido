import Foundation
import Testing

@testable import Eido

struct HealthWordsTests {
    private func page(_ problems: [String], mac: String = "answering") throws -> SetupPage {
        try SetupAnswers.decoded(SetupAnswers.page(mac: mac, problems: problems))
    }

    private let whole = HealthProof(
        backup: HealthProof.Backup(status: "fresh", lastSuccess: "2026-05-01T02:00:00Z"), chain: HealthProof.Chain(ok: true, rows: 12, brokenAtSeq: nil))
    private let broken = HealthProof(backup: nil, chain: HealthProof.Chain(ok: false, rows: nil, brokenAtSeq: 7))

    @Test("everything works only when nothing is wrong, the whole of eido answers and the record holds")
    func titles() throws {
        let note = SetupAnswers.problem("a", "x", "note"), warn = SetupAnswers.problem("b", "x", "warn")
        let stop = SetupAnswers.problem("activity.chain", "broken", "stop")
        #expect(try HealthModel.title(page([note]), whole) == "Everything works")
        #expect(try HealthModel.title(page([note, warn]), whole) == "1 thing needs you")
        #expect(try HealthModel.title(page([], mac: "not-answering"), whole) == "Only half of eido is answering")
        #expect(try HealthModel.title(page([]), broken) == "1 thing needs you")
        #expect(try HealthModel.title(page([warn, stop]), broken) == "2 things need you", "the record is not counted twice")
    }

    @Test("a backup and a record that could not be read, or do not hold, are never shown as fine")
    func proof() {
        #expect(whole.lines.map(\.state) == [.done, .done])
        #expect(whole.record.detail == "Checked just now, whole: 12 steps")
        #expect(HealthProof(backup: nil, chain: nil).lines.map(\.state) == [.waiting, .waiting])
        #expect(broken.record.state == .stopped)
        #expect(broken.record.detail == "It does not add up at step 7.")
        let stale = HealthProof(backup: HealthProof.Backup(status: "stale", lastSuccess: "2026-04-01T02:00:00Z"), chain: nil)
        #expect(stale.backup?.state == .waiting)
        #expect(HealthProof(backup: HealthProof.Backup(status: "never_run", lastSuccess: nil), chain: nil).backup == nil)
    }

    private func part(_ name: String, _ state: String, message: String? = nil) -> EidoParts.Part {
        EidoParts.Part(name: name, state: state, controllable: name == "core" || name == "llama", message: message)
    }

    @Test("a part can be asked only for what it can do now")
    func verbs() {
        #expect(part("core", "running").verbs == [.restart, .stop])
        #expect(part("llama", "stopped").verbs == [.start])
        #expect(part("core", "starting").verbs.isEmpty)
        #expect(part("gate", "stopped").verbs.isEmpty)
    }

    @Test("a part that was never set up did not stop, and nothing can be asked of it")
    func missing() {
        let model = part("llama", "unavailable")
        #expect(model.mark == .off)
        #expect(model.verbs.isEmpty)
        #expect(EidoParts.summary([part("gate", "running"), model]) == "AI on your Mac: not set up")
        #expect(EidoParts.mark([part("gate", "running"), model]) == .off)
        #expect(EidoParts.mark([part("core", "stopped"), model]) == .stopped)
        #expect(EidoParts.mark([part("core", "starting"), part("gate", "stopped")]) == .busy)
        #expect(EidoParts.mark([part("gate", "running")]) == .so)
    }

    @Test("the Mac's message for its log is not read out")
    func message() {
        #expect(part("core", "stopped", message: "exit 78: ENOENT").detail == "Stopped. The last try did not work.")
        #expect(part("core", "stopped").detail == "Stopped")
        #expect(part("core", "running", message: "exit 78").detail == "Running")
    }

    @Test("a state this app does not know is not called running")
    func unknownState() {
        #expect(part("core", "melting").mark == .stopped)
        #expect(EidoParts.summary([part("gate", "running"), part("core", "melting")]) == "Mail, calendar and files: not running")
        #expect(EidoParts.summary([part("gate", "running")]) == "All parts are running")
    }
}

@MainActor
struct HealthModelTests {
    private let gate: SettingsTestGate
    private let model: HealthModel

    private init() throws {
        let signer = SoftwareSigner(hasKey: true)
        gate = try SettingsTestGate(signer: signer)
        model = HealthModel(session: try settingsTestSession(gate.transport, signer: signer))
        gate.answers("GET /api/gate/setup", SetupAnswers.page())
        gate.answers("GET /api/gate/admin/stack", Self.stack("running"))
    }

    private static func stack(_ core: String) -> String {
        #"{"supervisor":"available","jobs":{"processes":[{"name":"core","state":"\#(core)","controllable":true},{"name":"gate","state":"running","controllable":false}],"tasks":[]}}"#
    }

    @Test("it goes on looking while something is wrong or moving, and rests when all is well")
    func looks() async throws {
        let t = try Self()
        await t.model.read()
        #expect(t.model.title == "Everything works")
        #expect(t.model.parts.value?.parts.map(\.name) == ["gate", "core"])
        #expect(t.model.wait(after: 0) == nil)
        t.gate.answers("GET /api/gate/admin/stack", Self.stack("starting"))
        await t.model.read()
        #expect(t.model.wait(after: 0) == .seconds(2))
        t.gate.answers("GET /api/gate/admin/stack", #"{"supervisor":"unavailable"}"#)
        t.gate.answers("GET /api/gate/setup", SetupAnswers.page(problems: [SetupAnswers.problem("a", "x", "warn")]))
        await t.model.read()
        #expect(t.model.wait(after: 0) == .seconds(4))
        #expect(t.model.parts.value?.parts.isEmpty == true)
    }

    @Test("what was well does not stay so while the Mac can't be reached, unless a part was just restarted")
    func away() async throws {
        let t = try Self()
        await t.model.read()
        t.gate.answers("GET /api/gate/setup") { _ in throw URLError(.timedOut) }
        await t.model.read()
        #expect(t.model.title == nil)
        t.model.taken()
        #expect(t.model.restart.note != nil)
        #expect(t.model.title == "Everything works")
    }

    @Test("a part is restarted by its name, and a refusal is said")
    func restarts() async throws {
        let t = try Self()
        await t.model.read()
        let core = try #require(t.model.parts.value?.parts.first { $0.name == "core" })
        t.gate.answers("POST /api/gate/admin/stack/restart") { body in
            body["names"] as? [String] == ["core"] ? (202, "{}") : (400, "{}")
        }
        await t.model.ask(.restart, of: core)
        #expect(t.model.problem == nil)
        #expect(t.model.restart.note != nil)
        t.gate.answers("POST /api/gate/admin/stack/stop", 503, #"{"code":"busy","message":"another stack job is running"}"#)
        await t.model.ask(.stop, of: core)
        #expect(t.model.problem == "Not done: another stack job is running.")
    }
}
