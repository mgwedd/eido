import Foundation

/// One line of the health card.
struct HealthLine: Identifiable, Equatable, Sendable {
    let id: String
    let state: FlowState
    let title: String
    let detail: String?
    /// What puts it right, in plain words.
    var fix: String?
    /// The exact command or setting for the Mac, as eido names it there.
    var command: String?
}

/// What runs on the Mac, its checks, the last backup and the record of every step, each as the
/// Mac reports it. Read only: starting and stopping parts stays on the Mac.
struct HealthReport: Equatable, Sendable {
    let parts: [HealthLine]
    let problems: [HealthLine]
    /// How many checks passed. Nil when the checks could not be read.
    let passed: Int?
    let backup: HealthLine
    let record: HealthLine

    var isWell: Bool { all.allSatisfy { $0.state == .done } }

    /// "eido is healthy", "2 things to look at".
    var title: String {
        let count = all.filter { $0.state != .done }.count
        if count == 0 { return "eido is healthy" }
        return count == 1 ? "1 thing to look at" : "\(count) things to look at"
    }

    private var all: [HealthLine] { parts + problems + [backup, record] }

    init(stack: Stack, checks: [Check]?, backup: Backup?, chain: Chain?) {
        parts = Self.parts(stack)
        problems = Self.problems(checks, supervised: stack.jobs != nil)
        passed = checks.map { $0.filter { $0.status == "ok" }.count }
        self.backup = Self.line(backup)
        record = Self.line(chain)
    }

    /// The stack is the card. A part that can't be read says so in its own line.
    static func read(_ gate: GateClient) async throws -> HealthReport {
        struct Doctor: Decodable, Sendable { let checks: [Check] }
        let api = gate.api
        async let doctor: Doctor? = try? api.get("/api/gate/admin/doctor", timeout: 60)
        async let backup: Backup? = try? api.get("/api/gate/backup/status")
        async let chain: Chain? = try? api.get("/api/gate/audit/chain", timeout: 60)
        let stack: Stack = try await api.get("/api/gate/admin/stack")
        return HealthReport(stack: stack, checks: await doctor?.checks, backup: await backup, chain: await chain)
    }

    // MARK: What the gate sends

    /// `GateAdminStack`: no `jobs` when the part that starts and stops the others does not answer.
    struct Stack: Decodable, Equatable, Sendable {
        struct Jobs: Decodable, Equatable, Sendable { let processes: [Process] }
        struct Process: Decodable, Equatable, Sendable {
            let name: String
            let state: String
            let message: String?
        }

        let jobs: Jobs?
    }

    struct Check: Decodable, Equatable, Sendable {
        struct Fix: Decodable, Equatable, Sendable {
            let action: String
            let text: String
        }

        let id: String
        let status: String
        let summary: String
        let fix: Fix?
    }

    struct Backup: Decodable, Equatable, Sendable {
        let status: String
        let lastSuccess: String?
    }

    struct Chain: Decodable, Equatable, Sendable {
        let ok: Bool
        let rows: Int?
        let brokenAtSeq: Int?
        let reason: String?
    }

    // MARK: In words

    private static func parts(_ stack: Stack) -> [HealthLine] {
        guard let processes = stack.jobs?.processes else {
            // The gate answered, so it runs.
            return [
                HealthLine(id: "gate", state: .done, title: "Approvals", detail: "Running"),
                HealthLine(
                    id: "supervisor", state: .stopped, title: "The part that starts the others",
                    detail: "Not answering, so the rest can't be read.", fix: "On your Mac, look at what runs.",
                    command: "pnpm stack:status"),
            ]
        }
        let order = ["gate", "web", "core", "llama"]
        let known = order.compactMap { name in processes.first { $0.name == name } }
        return (known + processes.filter { !order.contains($0.name) }).map(part)
    }

    private static func part(_ process: Stack.Process) -> HealthLine {
        let title = switch process.name {
        case "gate": "Approvals"
        case "web": "Web app"
        case "core": "Answers and sync"
        case "llama": "AI on your Mac"
        default: process.name
        }
        let moves = ["running": "Running", "starting": "Starting", "stopping": "Stopping"]
        if let moving = moves[process.state] {
            return HealthLine(id: process.name, state: .done, title: title, detail: moving)
        }
        let state = process.state == "stopped" ? "Stopped" : "Not available"
        return HealthLine(
            id: process.name, state: .stopped, title: title,
            detail: process.message.map { "\(state). \($0)" } ?? state, fix: "Start it in eido on your Mac.")
    }

    /// Failures first, then warnings, each in the order the Mac listed them.
    private static func problems(_ checks: [Check]?, supervised: Bool) -> [HealthLine] {
        guard let checks else {
            // Without the part that runs them there are no checks, and its own line says so.
            return supervised
                ? [HealthLine(id: "checks", state: .stopped, title: "The Mac's checks", detail: "They could not be read.")]
                : []
        }
        let failed = checks.filter { $0.status == "fail" }, others = checks.filter { $0.status != "fail" && $0.status != "ok" }
        return (failed + others).enumerated().map { index, check in
            HealthLine(
                id: "check-\(index)-\(check.id)", state: check.status == "fail" ? .stopped : .waiting,
                title: subject(check.id), detail: check.summary, fix: check.fix.map { plain($0.action) },
                command: check.fix?.text)
        }
    }

    private static func subject(_ check: String) -> String {
        switch check {
        case "node": "Node, which runs eido"
        case "dependencies": "eido's packages"
        case "settings", "stack-config": "eido's settings"
        case "tailscale": "Tailscale"
        case "web-env": "Sign-in of the web app"
        case "keychain": "eido's keychain"
        case "gate-volume": "Where approvals are kept"
        case "vault": "Where passwords are kept"
        case "push": "Alerts in a browser"
        case "llama-pin": "The AI model"
        case "llama-health": "AI on your Mac"
        case "gmail": "Gmail sign-in"
        case "relay": "The link for assistants"
        case "disk": "Free space on your Mac"
        case "stack": "eido's parts"
        case "update": "A newer eido"
        case "ports": "Background parts"
        default: check
        }
    }

    private static func plain(_ fix: String) -> String {
        switch fix {
        case "install-node": "Install the right version of Node on your Mac."
        case "install-dependencies": "Install eido's packages again on your Mac."
        case "start-tailscale": "Open Tailscale on your Mac."
        case "connect-tailscale": "Connect Tailscale on your Mac."
        case "enable-magicdns": "Turn on Tailscale's names on your Mac."
        case "create-web-env", "add-web-env-keys", "add-base-url", "fix-settings": "Correct this setting on your Mac."
        case "run-setup": "Run eido's set-up again on your Mac."
        case "use-keychain-file", "chmod-keychain": "Correct the keychain file on your Mac."
        case "move-gate-data": "Keep this data on your Mac's own disk."
        case "unlock-keychain": "Unlock eido's keychain on your Mac."
        case "install-llama-build", "download-model": "Install the AI model again on your Mac."
        case "start-llama": "Start the AI on your Mac."
        case "free-port": "Another program is in the way on your Mac. Close it."
        case "check-relay": "Check the link for assistants on your Mac."
        case "free-disk": "Free some space on your Mac."
        case "restart-stack": "Restart eido on your Mac."
        case "update-stack": "Update eido on your Mac."
        default: "Fix this on your Mac."
        }
    }

    private static func line(_ backup: Backup?) -> HealthLine {
        let title = "Last backup"
        guard let backup else {
            return HealthLine(id: "backup", state: .stopped, title: title, detail: "It could not be read.")
        }
        guard backup.status != "never_run", let last = backup.lastSuccess.flatMap(ISODate.parse) else {
            return HealthLine(id: "backup", state: .waiting, title: title, detail: "No backup yet",
                              fix: "Set up backups on your Mac.")
        }
        let when = last.formatted(date: .abbreviated, time: .shortened)
        return backup.status == "fresh"
            ? HealthLine(id: "backup", state: .done, title: title, detail: when)
            : HealthLine(id: "backup", state: .stopped, title: title, detail: "\(when), more than 36 hours ago",
                         fix: "Look at the backups on your Mac.")
    }

    private static func line(_ chain: Chain?) -> HealthLine {
        let title = "Record of every step"
        guard let chain else {
            return HealthLine(id: "record", state: .stopped, title: title, detail: "It could not be checked.")
        }
        if chain.ok {
            let rows = chain.rows ?? 0
            return HealthLine(id: "record", state: .done, title: title,
                              detail: "Checked just now, complete: \(rows.formatted()) \(rows == 1 ? "step" : "steps")")
        }
        let reason = switch chain.reason {
        case "prev_hash_mismatch": "A step does not follow from the one before it."
        case "seq_gap": "A step is missing."
        case "bad_genesis": "The first step is not a valid start."
        case "head_mismatch": "The end of the record is not the one that was stored."
        default: "It does not add up."
        }
        return HealthLine(
            id: "record", state: .stopped, title: title, detail: "\(reason) At step \(chain.brokenAtSeq ?? 0).",
            fix: "Nothing here can repair it. Look at eido on your Mac before you approve more.")
    }
}
