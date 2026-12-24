import Foundation
import Testing

@testable import Eido

struct SettingsHealthTests {
    private typealias Stack = HealthReport.Stack
    private typealias Jobs = HealthReport.Stack.Jobs
    private typealias Process = HealthReport.Stack.Process
    private typealias Check = HealthReport.Check
    private typealias Backup = HealthReport.Backup
    private typealias Chain = HealthReport.Chain

    private static let running = Stack(jobs: Jobs(processes: [
        Process(name: "llama", state: "running", message: nil), Process(name: "gate", state: "running", message: nil),
    ]))
    private static let backup = Backup(status: "fresh", lastSuccess: "2026-10-18T02:00:00Z")
    private static let whole = Chain(ok: true, rows: 12, brokenAtSeq: nil, reason: nil)

    private func report(
        _ stack: Stack = SettingsHealthTests.running, checks: [Check]? = [],
        backup: Backup? = SettingsHealthTests.backup, chain: Chain? = SettingsHealthTests.whole
    ) -> HealthReport {
        HealthReport(stack: stack, checks: checks, backup: backup, chain: chain)
    }

    @Test("eido is healthy only when every part, the backup and the record are")
    func healthy() {
        #expect(report().title == "eido is healthy")
        #expect(report().parts.map(\.title) == ["Approvals", "AI on your Mac"])
        #expect(report(Stack(jobs: Jobs(processes: [Process(name: "core", state: "stopped", message: nil)]))).title
            == "1 thing to look at")
        #expect(!report(backup: Backup(status: "stale", lastSuccess: "2026-10-01T02:00:00Z")).isWell)
        #expect(!report(backup: Backup(status: "never_run", lastSuccess: nil)).isWell)
        #expect(!report(chain: Chain(ok: false, rows: nil, brokenAtSeq: 7, reason: "seq_gap")).isWell)
    }

    @Test("what could not be read is never taken for well")
    func unread() {
        #expect(!report(checks: nil).isWell)
        #expect(!report(backup: nil).isWell)
        #expect(!report(chain: nil).isWell)
        #expect(report(Stack(jobs: nil), checks: nil).parts.last?.command == "pnpm stack:status")
    }

    @Test("failures come before warnings, each with its fix in words and the exact command")
    func problems() {
        let checks = [
            Check(id: "disk", status: "warn", summary: "3 GB free", fix: Check.Fix(action: "free-disk", text: "free space")),
            Check(id: "vault", status: "ok", summary: "fine", fix: nil),
            Check(id: "stack", status: "fail", summary: "core stopped", fix: Check.Fix(action: "restart-stack", text: "pnpm stack:update")),
        ]
        let read = report(checks: checks)
        #expect(read.problems.map(\.title) == ["eido's parts", "Free space on your Mac"])
        #expect(read.problems.map(\.state) == [.stopped, .waiting])
        #expect(read.problems.first?.fix == "Restart eido on your Mac.")
        #expect(read.problems.first?.command == "pnpm stack:update")
        #expect(read.passed == 1)
    }

    @Test("a broken record says where and why")
    func brokenRecord() {
        #expect(report(chain: Chain(ok: false, rows: nil, brokenAtSeq: 7, reason: "seq_gap")).record.detail
            == "A step is missing. At step 7.")
    }

    @Test("a state this app does not know is not called running")
    func unknownState() {
        let odd = report(Stack(jobs: Jobs(processes: [Process(name: "core", state: "melting", message: nil)])))
        #expect(odd.parts.first?.state == .stopped)
    }
}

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
        #expect(model.review?.new.map(\.title) == ["Move files"])
        await model.allow()
        await model.loader.refresh()
        #expect(model.loader.value?.map.title == "Every connection works")
        await model.connect("things")
        #expect(model.notice?.text == "Things is connected.")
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

    @Test("the demo's Mac is well")
    func health() async throws {
        let t = try Self()
        let report = try await HealthReport.read(t.session.gate)
        #expect(report.title == "eido is healthy")
        #expect(await AlertSender.read(t.session.gate.api) == .ready)
    }
}
