import Foundation
import Observation

/// One line of the health card about something that has a state.
struct HealthLine: Identifiable, Equatable, Sendable {
    let id: String
    let state: FlowState
    let title: String
    let detail: String
}

/// The parts of eido that run on the Mac (`GateAdminStack`): no `jobs` when the part that starts and
/// stops the others does not answer.
struct EidoParts: Decodable, Equatable, Sendable {
    struct Jobs: Decodable, Equatable, Sendable { let processes: [Part] }

    struct Part: Decodable, Equatable, Identifiable, Sendable {
        let name: String
        let state: String
        let controllable: Bool
        let message: String?

        var id: String { name }
        var isRunning: Bool { state == "running" }
        var isMoving: Bool { state == "starting" || state == "stopping" }
        /// Never set up, so it did not stop: the setup asks for it.
        var isMissing: Bool { state == "unavailable" }

        /// What the part does for the person.
        var title: String {
            switch name {
            case "gate": "Approvals and sign-in"
            case "web": "The web app"
            case "core": "Mail, calendar and files"
            case "llama": "AI on your Mac"
            default: name
            }
        }

        var standing: String {
            switch state {
            case "running": "Running"
            case "starting": "Starting"
            case "stopping": "Stopping"
            case "stopped": "Stopped"
            case "unavailable": "Not set up"
            default: "Not running"
            }
        }

        /// The Mac's own message is for its log; what to do about it is among the problems.
        var detail: String { state == "stopped" && message != nil ? "Stopped. The last try did not work." : standing }

        var mark: SetupMark { isRunning ? .so : isMoving ? .busy : isMissing ? .off : .stopped }

        /// What can be asked of the part as it is now. The gate and the web app can't be stopped: that
        /// would take the button away with them.
        var verbs: [GateActs.PartVerb] {
            guard controllable else { return [] }
            if isRunning { return [.restart, .stop] }
            return state == "stopped" ? [.start] : []
        }
    }

    let jobs: Jobs?

    private static let order = ["gate", "web", "core", "llama"]

    /// In a fixed order, with a part this app does not know last.
    var parts: [Part] {
        let all = jobs?.processes ?? []
        return Self.order.compactMap { name in all.first { $0.name == name } } + all.filter { !Self.order.contains($0.name) }
    }

    /// The mark over all of them: the one that needs the most.
    static func mark(_ parts: [Part]) -> SetupMark {
        let order: [SetupMark] = [.busy, .stopped, .off]
        return order.first { mark in parts.contains { $0.mark == mark } } ?? .so
    }

    /// One is on its way or stopped, so the list stands open.
    static func isMoving(orStopped parts: [Part]) -> Bool {
        parts.contains { $0.mark == .busy || $0.mark == .stopped }
    }

    /// "All parts are running", or how many are not.
    static func summary(_ parts: [Part]) -> String {
        let away = parts.filter { !$0.isRunning }
        guard let only = away.first else { return "All parts are running" }
        return away.count > 1 ? "\(away.count) parts are not running" : "\(only.title): \(only.standing.lowercased())"
    }
}

/// The last backup and the record of what eido did, each as the Mac reports it. What is wrong with
/// either, and what to do, is among the Mac's problems.
struct HealthProof: Equatable, Sendable {
    /// `GateBackupStatus`.
    struct Backup: Decodable, Equatable, Sendable {
        let status: String
        let lastSuccess: String?
    }

    /// `GateAuditChainStatus`.
    struct Chain: Decodable, Equatable, Sendable {
        let ok: Bool
        let rows: Int?
        let brokenAtSeq: Int?
    }

    /// Nil when no backup ever ran, which the Mac's own note says better.
    let backup: HealthLine?
    let record: HealthLine
    let isRecordBroken: Bool

    var lines: [HealthLine] { [backup, record].compactMap { $0 } }

    /// `chain` and `backup` are nil when they could not be read.
    init(backup: Backup?, chain: Chain?) {
        self.backup = Self.line(backup)
        record = Self.line(chain)
        isRecordBroken = chain?.ok == false
    }

    static func read(_ api: APIClient) async -> HealthProof {
        async let backup: Backup? = try? api.get("/api/gate/backup/status")
        async let chain: Chain? = try? api.get("/api/gate/audit/chain", timeout: 60)
        return HealthProof(backup: await backup, chain: await chain)
    }

    private static func line(_ backup: Backup?) -> HealthLine? {
        guard let backup else { return HealthLine(id: "backup", state: .waiting, title: "Last backup", detail: "It could not be read.") }
        guard let last = backup.lastSuccess.flatMap(ISODate.parse) else { return nil }
        return HealthLine(
            id: "backup", state: backup.status == "fresh" ? .done : .waiting, title: "Last backup",
            detail: last.formatted(date: .abbreviated, time: .shortened))
    }

    private static func line(_ chain: Chain?) -> HealthLine {
        func line(_ state: FlowState, _ detail: String) -> HealthLine {
            HealthLine(id: "record", state: state, title: "Record of every step", detail: detail)
        }
        guard let chain else { return line(.waiting, "It could not be checked.") }
        guard chain.ok else { return line(.stopped, "It does not add up at step \(chain.brokenAtSeq ?? 0).") }
        let rows = chain.rows ?? 0
        return line(.done, "Checked just now, whole: \(rows.formatted()) \(rows == 1 ? "step" : "steps")")
    }
}

/// The doctor: what is wrong with its one next step, what eido put right by itself, what runs, the
/// last backup and the record.
@MainActor
@Observable
final class HealthModel {
    let loader: Loader<SetupPage>
    let parts: Loader<EidoParts>
    let proof: Loader<HealthProof>
    let restart = RestartWait()
    /// The part something was asked of, and what.
    private(set) var asking: String?
    private(set) var problem: String?
    /// Bumped by "Check now".
    private(set) var round = 0

    private let session: Session

    init(session: Session) {
        self.session = session
        let api = session.gate.api
        loader = session.loader { try await SetupPage.read(api) }
        parts = session.loader { try await api.get("/api/gate/admin/stack") }
        proof = session.loader { await HealthProof.read(api) }
    }

    func read() async {
        let running = parts
        async let isRead: Void = running.refresh()
        await loader.refresh()
        await isRead
    }

    /// Reads again while something is wrong or moving, so a step done on the Mac shows here by itself.
    func wait(after tries: Int) -> Duration? {
        if loader.problem == .refused { return nil }
        if parts.value?.parts.contains(where: \.isMoving) == true { return .seconds(2) }
        let isCalm = loader.problem == nil && restart.note == nil
            && loader.value.map { !$0.isMacAway && $0.wrong.isEmpty } == true
        return isCalm ? nil : Pace.gentle(tries)
    }

    func checkNow() {
        problem = nil
        round += 1
    }

    /// The Mac took a repair or a setting.
    func taken() {
        restart.begin()
        session.changed()
    }

    func ask(_ verb: GateActs.PartVerb, of part: EidoParts.Part) async {
        guard asking == nil else { return }
        asking = part.name
        problem = nil
        let answer = await GateActs(session).ask(verb, of: part.name, reason: Self.words(verb, part))
        asking = nil
        problem = answer.problem
        if answer == .taken { taken() }
        if answer == .unclear { session.changed() }
    }

    // MARK: In words

    nonisolated static func words(_ verb: GateActs.PartVerb) -> String {
        switch verb {
        case .start: "Start"
        case .restart: "Restart"
        case .stop: "Stop"
        }
    }

    nonisolated static func words(_ verb: GateActs.PartVerb, _ part: EidoParts.Part) -> String {
        "\(words(verb)) \(part.title)"
    }

    var title: String? {
        guard let page = loader.value, loader.problem == nil || restart.note != nil else { return nil }
        return Self.title(page, proof.value)
    }

    nonisolated static func title(_ page: SetupPage, _ proof: HealthProof?) -> String {
        // The record is checked apart, so it can be found broken before the Mac's list says so.
        let isUnlisted = proof?.isRecordBroken == true && !page.wrong.contains { $0.check == "activity.chain" }
        let count = page.wrong.count + (isUnlisted ? 1 : 0)
        if count == 1 { return "1 thing needs you" }
        if count > 1 { return "\(count) things need you" }
        return page.isMacAway ? "Only half of eido is answering" : "Everything works"
    }
}
