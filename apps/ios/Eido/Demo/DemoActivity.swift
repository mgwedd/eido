import Foundation

/// The demo's record of what eido did: two weeks of made-up changes, the few that need Sam, and
/// what each route about them answers. Undoing, trying again, settling and stopping Claude change it.
enum DemoActivity {
    struct State {
        fileprivate struct Row {
            let seq: Int
            let at: Date
            let actor: String
            let shown: String
            let action: String
            let target: String
            var description: String?
            var title: String?
            var undo = "none"
            /// Its kind, for a change that is part of the run.
            var kind: String?
        }

        fileprivate struct Step {
            let at: Date
            let from: String?
            let to: String
            let actor: String
            var reason: String?
        }

        fileprivate struct Stopped {
            let id: String
            let kind: String
            let connector: String
            let title: String?
            let outcome: String
            let code: String
            let at: Date
        }

        /// Oldest first, as they were written.
        fileprivate var rows: [Row] = []
        fileprivate var steps: [String: [Step]] = [:]
        fileprivate var stopped: [Stopped] = []
        fileprivate var proposals = 0
        /// The proposal made from what was approved of an altered change, by the id of that change.
        fileprivate var resends: [String: String] = [:]
        /// Who gets what, as far as this card asks: Claude may change to-dos without asking.
        fileprivate var access: JSONValue = [
            "edition": 1, "dial": 3, "groups": [],
            "lines": [["party": "claude", "thing": "area:todos", "see": 100, "hide": ["numbers"], "act": 2]],
        ]
        fileprivate var accessChanges = 0
        fileprivate var accessHash: String { ApprovalChallenge.hash(of: "demo rules \(accessChanges)") }

        init(now: Date) {
            for days in stride(from: 14, through: 3, by: -1) { quietDay(now.addingTimeInterval(TimeInterval(-days) * 86_400), days) }
            for days in [2, 1] { fullDay(now.addingTimeInterval(TimeInterval(-days) * 86_400), days) }
            today(now)
        }

        // MARK: What happened

        /// A change eido made on its own, which can be undone.
        private mutating func alone(_ id: String, _ description: String, title: String? = nil, at: Date) {
            suggest(id, title: title, at: at)
            step(id, from: "proposed", to: "approved", "policy", "auto", "Allowed by your rules", title: title, at: at)
            step(id, from: "approved", to: "executed", "executor", "auto", description, title: title, at: at, undo: "available")
        }

        /// A change Sam approved and that ran.
        mutating func approved(_ id: String, _ description: String, title: String? = nil, at: Date, undo: String = "none") {
            ask(id, title: title, at: at)
            step(id, from: "pending", to: "approved", "approver", "you", "You approved it", title: title, at: at)
            step(id, from: "approved", to: "executed", "executor", "you", description, title: title, at: at, undo: undo)
        }

        /// A change Sam said no to.
        mutating func rejected(_ id: String, title: String? = nil, reason: String? = nil, at: Date) {
            ask(id, title: title, at: at)
            step(
                id, from: "pending", to: "rejected", "approver", "you", "You rejected it", title: title, at: at,
                reason: reason)
        }

        /// A change Sam approved and that did not run.
        private mutating func stop(_ item: Stopped) {
            ask(item.id, title: item.title, at: item.at.addingTimeInterval(-120))
            step(
                item.id, from: "pending", to: "approved", "approver", "you", "You approved it", title: item.title,
                at: item.at.addingTimeInterval(-1))
            let action = item.code == "hash_mismatch" ? "alert.hash_mismatch"
                : item.outcome == "unknown" ? "execute.outcome_unknown" : "execute.\(item.outcome).\(item.code)"
            write(action, item.id, "executor", "you", title: item.title, at: item.at)
            if item.outcome == "failed" {
                steps[item.id, default: []].append(
                    Step(at: item.at, from: "approved", to: "failed", actor: "executor", reason: item.code))
            }
            stopped.append(item)
        }

        private mutating func suggest(_ id: String, title: String?, at: Date) {
            write("intent.proposed", id, "data-plane", "auto", title: title, at: at)
            steps[id] = [Step(at: at, from: nil, to: "proposed", actor: "data-plane")]
        }

        private mutating func ask(_ id: String, title: String?, at: Date) {
            suggest(id, title: title, at: at.addingTimeInterval(-600))
            step(
                id, from: "proposed", to: "pending", "policy", "auto", "Asked for your approval", title: title,
                at: at.addingTimeInterval(-600))
        }

        fileprivate mutating func step(
            _ id: String, from: String, to: String, _ actor: String, _ shown: String, _ description: String?,
            title: String?, at: Date, reason: String? = nil, undo: String = "none"
        ) {
            write(
                to == "executed" && actor == "executor" ? "execute" : "intent.transition", id, actor, shown,
                description: description, title: title, at: at, undo: undo)
            steps[id, default: []].append(Step(at: at, from: from, to: to, actor: actor, reason: reason))
        }

        fileprivate mutating func write(
            _ action: String, _ target: String, _ actor: String, _ shown: String, description: String? = nil,
            title: String? = nil, at: Date, undo: String = "none", kind: String? = nil
        ) {
            rows.append(Row(
                seq: rows.count + 1, at: at, actor: actor, shown: shown, action: action, target: target,
                description: description, title: title, undo: undo, kind: kind))
        }

        /// What Claude did one after another for the workshop, without asking.
        private mutating func run(endingAt end: Date) {
            let added = ("things.add_todo", "Added a to-do in Things")
            let changed = ("things.update_todo", "Updated a to-do in Things")
            let made: [((String, String), String, String)] = [
                (added, "Print name tags", "available"), (added, "Order coffee for 24", "available"),
                (added, "Book the projector", "available"), (added, "Bring the extension cord", "available"),
                (added, "Ask Ada about parking", "available"), (changed, "Pack the workshop box", "available"),
                (changed, "Pick up the printed slides", "available"),
                (("things.schedule_todo", "Scheduled a to-do in Things"), "Charge the clicker", "available"),
                // It repeats, so its next copy is there already.
                (("things.complete_todo", "Completed a to-do in Things"), "Back up the laptop", "none"),
            ]
            for (index, change) in made.enumerated() {
                let id = "demo-many-\(index + 1)"
                let at = end.addingTimeInterval(TimeInterval(index + 1 - made.count) * 40)
                suggest(id, title: change.1, at: at)
                steps[id, default: []] += [
                    Step(at: at, from: "proposed", to: "approved", actor: "policy"),
                    Step(at: at, from: "approved", to: "executed", actor: "executor"),
                ]
                write(
                    "execute", id, "executor", "auto", description: change.0.1, title: change.1, at: at, undo: change.2,
                    kind: change.0.0)
            }
            write("changes.many", "claude", "gate", "gate", at: end)
        }

        // MARK: The days

        private mutating func quietDay(_ day: Date, _ days: Int) {
            write("session.created", "demo-iphone", "gate", "gate", at: day.addingTimeInterval(-7200))
            write("things.read.lists", "things", "data-plane", "auto", at: day.addingTimeInterval(-7000))
            alone("demo-archive-\(days)", "Archived \(days) messages in Gmail", at: day.addingTimeInterval(-6000))
            if days.isMultiple(of: 3) {
                approved(
                    "demo-old-\(days)", "Added an event in Apple Calendar", title: "Check the lines on slip 22",
                    at: day.addingTimeInterval(-3000))
            }
        }

        private mutating func fullDay(_ day: Date, _ days: Int) {
            write("session.created", "demo-iphone", "gate", "gate", at: day.addingTimeInterval(-9000))
            write("mail.read.messages", "proton-mail", "data-plane", "auto", at: day.addingTimeInterval(-8900))
            alone("demo-read-\(days)", "Marked \(days + 2) messages read in Gmail", at: day.addingTimeInterval(-8000))
            if days == 1 {
                approved("demo-draft", "Saved an email draft in Gmail", at: day.addingTimeInterval(-7000))
                approved(
                    "demo-file", "Moved a file to eido's trash", at: day.addingTimeInterval(-5000), undo: "available")
            } else {
                approved("demo-reply", "Replied to an email", at: day.addingTimeInterval(-7000))
                write("policy.changed", "policy", "owner", "you", at: day.addingTimeInterval(-6000))
            }
            alone(
                "demo-tidy-\(days)", "Scheduled a to-do in Things", title: days == 1 ? "Order dock lines" : "Call Kai back",
                at: day.addingTimeInterval(-4000))
        }

        private mutating func today(_ now: Date) {
            func ago(_ minutes: Int) -> Date { now.addingTimeInterval(TimeInterval(-minutes) * 60) }
            write("session.created", "demo-iphone", "gate", "gate", at: ago(200))
            alone("demo-camera", "Added a to-do in Things", title: "Charge the camera", at: ago(190))
            rejected("demo-labels", title: "Print desk labels", reason: "not_needed", at: ago(170))
            stop(Stopped(
                id: "demo-closed", kind: "things.cancel_todo", connector: "things", title: "Sell the old sails",
                outcome: "failed", code: "closed", at: ago(165)))
            stop(Stopped(
                id: "demo-unsure", kind: "email.reply", connector: "gmail", title: nil, outcome: "unknown",
                code: "outcome_unknown", at: ago(160)))
            stop(Stopped(
                id: "demo-altered", kind: "email.send", connector: "gmail", title: nil, outcome: "failed",
                code: "hash_mismatch", at: ago(140)))
            write("things.read.items", "things", "data-plane", "auto", at: ago(130))
            write("apple.read.list_events", "apple-eventkit", "data-plane", "auto", at: ago(129))
            alone("demo-marked", "Marked 3 messages read in Gmail", at: ago(110))
            stop(Stopped(
                id: "demo-failed", kind: "things.add_todo", connector: "things", title: "Renew the slip 22 lease",
                outcome: "refused", code: "session_unavailable", at: ago(90)))
            ask("demo-books", title: "Return the library books", at: ago(70))
            step(
                "demo-books", from: "pending", to: "rejected", "gate", "gate", "Already done in Things, so eido let it go",
                title: "Return the library books", at: ago(70), reason: "todo_completed")
            approved("demo-sent", "Sent an email from Gmail", at: ago(45))
            run(endingAt: ago(34))
            write("egress_allowed", "gmail", "gate", "gate", at: ago(30))
            alone("demo-plants", "Added a to-do in Things", title: "Water the plants", at: ago(20))
        }
    }

    // MARK: Answers

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/audit") { return page(request, world.activity) }
        if request.matches("GET", "/api/gate/audit/chain") {
            return .ok(["ok": true, "rows": .number(Double(world.activity.rows.count))])
        }
        if request.matches("GET", "/api/gate/executions/not-run") {
            return .ok(["items": .array(open(world).reversed().map(item))])
        }
        if request.matches("GET", "/api/gate/approvals/*/history") { return history(request.path[3], world.activity) }
        if request.matches("GET", "/api/gate/executions/*/altered") { return altered(request.path[3], world) }
        if request.matches("POST", "/api/gate/executions/*/altered/resend") { return resend(request.path[3], &world) }
        if request.matches("POST", "/api/gate/executions/*/altered/discard") { return discard(request.path[3], &world) }
        if request.matches("POST", "/api/gate/executions/undo") {
            let ids = request.body["ids"]?.strings ?? []
            return ids.isEmpty ? .refuse(400, "invalid_request") : .ok(["items": .array(ids.map { undo($0, &world) })])
        }
        if request.matches("GET", "/api/gate/access") { return .ok(access(world.activity)) }
        if request.matches("POST", "/api/gate/access/close") { return close(request.body, &world) }
        if request.matches("POST", "/api/gate/executions/*/retry") { return retry(request.path[3], &world) }
        if request.matches("POST", "/api/gate/executions/*/discard-draft") { return discardDraft(request.path[3], &world) }
        if request.matches("POST", "/api/gate/executions/*/resolve") {
            return resolve(request.path[3], happened: request.body["happened"]?.bool ?? false, &world)
        }
        return nil
    }

    private static func page(_ request: DemoRequest, _ state: State) -> DemoReply {
        let before = request.query["before"].flatMap { Int($0) } ?? Int.max
        let limit = request.query["limit"].flatMap { Int($0) } ?? 50
        let everything = request.query["view"] == nil
        let asked = request.query["run"].map { id -> Set<String> in
            state.rows.contains { $0.target == id && $0.kind != nil } ? Set(many(state).map(\.target)) : [id]
        }
        let found = state.rows.reversed().filter { row in
            guard row.seq < before else { return false }
            if let asked { return asked.contains(row.target) && row.action == "execute" }
            return everything || !ActivityWords.isRead(row.action)
        }
        let page = found.prefix(limit)
        var reply: [String: JSONValue] = ["entries": .array(page.map(entry))]
        if page.contains(where: { $0.kind != nil }) { reply["runs"] = [run(state)] }
        if found.count > limit { reply["nextBefore"] = .number(Double(found[limit - 1].seq)) }
        return .ok(.object(reply))
    }

    /// The changes of the one run there is, oldest first.
    private static func many(_ state: State) -> [State.Row] { state.rows.filter { $0.kind != nil } }

    private static func run(_ state: State) -> JSONValue {
        let rows = many(state)
        func counted(_ rows: [State.Row]) -> [(String, [State.Row])] {
            var kinds: [String] = []
            for kind in rows.compactMap(\.kind) where !kinds.contains(kind) { kinds.append(kind) }
            return kinds.map { kind in (kind, rows.filter { $0.kind == kind }) }
        }
        let kinds = counted(rows).map { kind, rows -> JSONValue in
            ["kind": .string(kind), "count": .number(Double(rows.count))]
        }
        let kept = counted(rows.filter { $0.undo == "none" }).map { kind, rows -> JSONValue in
            [
                "kind": .string(kind), "count": .number(Double(rows.count)),
                "titles": .array(rows.reversed().prefix(3).compactMap(\.title).map(JSONValue.string)),
            ]
        }
        let now = Date()
        return [
            "id": .string(rows.first?.target ?? ""), "party": "claude", "from": demoStamp(rows.first?.at ?? now),
            "to": demoStamp(rows.last?.at ?? now), "changes": .number(Double(rows.count)), "kinds": .array(kinds),
            "undoIds": .array(rows.reversed().filter { $0.undo == "available" }.map { .string($0.target) }),
            "undone": .number(Double(rows.filter { $0.undo == "done" }.count)), "cannotUndo": .array(kept),
        ]
    }

    private static func entry(_ row: State.Row) -> JSONValue {
        var entry: [String: JSONValue] = [
            "seq": .number(Double(row.seq)), "ts": demoStamp(row.at), "actor": .string(row.actor),
            "displayActor": .string(row.shown), "undo": .string(row.undo), "action": .string(row.action),
            "target": .string(row.target), "detailHash": .string(ApprovalChallenge.hash(of: "demo row \(row.seq)")),
        ]
        if let description = row.description { entry["description"] = .string(description) }
        if let title = row.title { entry["title"] = .string(title) }
        if row.kind != nil { entry["run"] = "demo-many-1" }
        return .object(entry)
    }

    private static func item(_ stopped: State.Stopped) -> JSONValue {
        var item: [String: JSONValue] = [
            "id": .string(stopped.id), "kind": .string(stopped.kind), "connector": .string(stopped.connector),
            "outcome": .string(stopped.outcome), "code": .string(stopped.code), "at": demoStamp(stopped.at),
        ]
        if let title = stopped.title { item["title"] = .string(title) }
        return .object(item)
    }

    private static func history(_ id: String, _ state: State) -> DemoReply {
        guard let steps = state.steps[id] else { return .refuse(404, "not_found") }
        let entries = steps.map { step -> JSONValue in
            var entry: [String: JSONValue] = [
                "at": demoStamp(step.at), "from": step.from.map(JSONValue.string) ?? .null, "to": .string(step.to),
                "actor": .string(step.actor),
            ]
            if let reason = step.reason { entry["reason"] = .string(reason) }
            return .object(entry)
        }
        return .ok(["intentId": .string(id), "entries": .array(entries)])
    }

    /// Takes one change back and says how it stands. Sam added to the notes of one since, so those stay.
    private static func undo(_ id: String, _ world: inout DemoWorld) -> JSONValue {
        guard let index = world.activity.rows.firstIndex(where: { $0.target == id && $0.undo == "available" }) else {
            let isUndone = world.activity.rows.contains { $0.target == id && $0.undo == "done" }
            return ["id": .string(id), "outcome": isUndone ? "already_undone" : "cannot"]
        }
        world.activity.rows[index].undo = "done"
        world.activity.write("undo", id, "executor", "auto", at: Date())
        world.activity.steps[id, default: []].append(
            State.Step(at: Date(), from: "executed", to: "executed", actor: "executor", reason: "undone"))
        guard id == "demo-many-6" else { return ["id": .string(id), "outcome": "undone"] }
        let left: JSONValue = ["field": "notes", "before": "Tape, markers, spare cables, the blue folder"]
        return ["id": .string(id), "outcome": "undone", "notPutBack": [left]]
    }

    private static func access(_ state: State) -> JSONValue {
        [
            "verified": true, "chosen": true, "review": false, "suggestions": [], "rules": state.access,
            "hash": .string(state.accessHash),
        ]
    }

    private static func close(_ body: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard let rules = body["rules"], rules.members != nil else { return .refuse(400, "invalid_request") }
        guard body["replaces"]?.string == world.activity.accessHash else { return .refuse(409, "stale") }
        world.activity.access = rules
        world.activity.accessChanges += 1
        world.activity.write("access.narrowed", "access-rules", "owner", "you", at: Date())
        return .ok(access(world.activity))
    }

    private static func retry(_ id: String, _ world: inout DemoWorld) -> DemoReply {
        guard let item = world.activity.stopped.first(where: { $0.id == id && $0.outcome == "refused" })
        else { return .refuse(409, "already_decided") }
        world.activity.stopped.removeAll { $0.id == id }
        world.activity.step(
            id, from: "approved", to: "executed", "executor", "you", "Added a to-do in Things", title: item.title,
            at: Date(), undo: "available")
        return .ok(["id": .string(id), "execution": "executed"])
    }

    private static func resolve(_ id: String, happened: Bool, _ world: inout DemoWorld) -> DemoReply {
        guard let item = world.activity.stopped.first(where: { $0.id == id && $0.outcome == "unknown" })
        else { return .refuse(409, "outcome_not_unknown") }
        world.activity.stopped.removeAll { $0.id == item.id }
        world.activity.step(
            item.id, from: "approved", to: happened ? "executed" : "failed",
            "approver", "you", happened ? "You said that it went through" : "You said that it did not go through",
            title: item.title, at: Date(),
            reason: happened ? "owner_resolved_happened" : "owner_resolved_not_happened")
        return .ok(["id": .string(id), "state": happened ? "executed" : "failed"])
    }

    // MARK: The altered email

    /// What did not run and is not settled. An altered change is settled once what was approved of it
    /// was put up again and approved.
    private static func open(_ world: DemoWorld) -> [State.Stopped] {
        world.activity.stopped.filter { item in
            guard let next = world.activity.resends[item.id] else { return true }
            return !world.approvals.decided.contains { $0.proposal.id == next && $0.isApproved }
        }
    }

    private static func stoppedAsAltered(_ id: String, _ world: DemoWorld) -> State.Stopped? {
        open(world).first { $0.id == id && $0.code == "hash_mismatch" }
    }

    private static func altered(_ id: String, _ world: DemoWorld) -> DemoReply {
        guard let item = stoppedAsAltered(id, world) else { return .refuse(409, "already_decided") }
        var reply: [String: JSONValue] = [
            "id": .string(id), "kind": .string(item.kind), "approvedAt": demoStamp(item.at.addingTimeInterval(-1)),
            "stoppedAt": demoStamp(item.at),
            "approved": ["payload": .string(marinaEmail(price: "$412.80")), "cut": false],
            "became": ["payload": .string(marinaEmail(price: "$912.80")), "cut": false], "resend": "available",
        ]
        if let next = world.activity.resends[id] {
            let isWaiting = world.approvals.waiting.contains { $0.id == next }
            reply["resend"] = "resent"
            reply["next"] = ["id": .string(next), "state": isWaiting ? "pending" : "rejected"]
            // The copy is kept only until it is decided.
            if !isWaiting { reply["approved"] = nil }
        }
        return .ok(.object(reply))
    }

    /// What was approved, up for a new approval. Asking again answers with the same proposal.
    private static func resend(_ id: String, _ world: inout DemoWorld) -> DemoReply {
        guard let item = stoppedAsAltered(id, world) else { return .refuse(409, "already_decided") }
        if let next = world.activity.resends[id] {
            guard let waits = world.approvals.waiting.first(where: { $0.id == next }) else {
                return .refuse(409, "already_decided")
            }
            return .ok(DemoApprovals.prepare(waits, &world))
        }
        let made = propose("\(id)-again", kind: item.kind, payload: marinaEmail(price: "$412.80"), signed: true, &world)
        world.activity.resends[id] = made.id
        return .ok(DemoApprovals.prepare(made, &world))
    }

    private static func discard(_ id: String, _ world: inout DemoWorld) -> DemoReply {
        guard let item = stoppedAsAltered(id, world) else { return .refuse(409, "already_decided") }
        if let next = world.activity.resends[id] { world.approvals.waiting.removeAll { $0.id == next } }
        world.activity.stopped.removeAll { $0.id == id }
        world.activity.write("altered.discarded", id, "approver", "you", title: item.title, at: Date())
        world.activity.steps[id, default: []].append(
            State.Step(at: Date(), from: "failed", to: "failed", actor: "approver", reason: "altered_discarded"))
        return .ok(["id": .string(id), "discarded": true])
    }

    /// Moving the draft to the trash is a change of its own, so it waits for Sam too.
    private static func discardDraft(_ id: String, _ world: inout DemoWorld) -> DemoReply {
        guard id == "demo-draft" else { return .refuse(409, "unavailable") }
        let payload = #"{"args":{"messageIds":["demo-draft-message"]},"connector":"gmail","kind":"email.trash"}"#
        let made = propose("\(id)-discard", kind: "email.trash", payload: payload, signed: false, &world)
        return .ok(["id": .string(made.id), "tier": "approval", "state": "pending"])
    }

    /// A proposal that waits for Sam. `signed` when a tap is never enough for it, whatever its kind.
    private static func propose(
        _ name: String, kind: String, payload: String, signed: Bool, _ world: inout DemoWorld
    ) -> DemoApprovals.Proposal {
        world.activity.proposals += 1
        let made = DemoApprovals.Proposal(
            id: "\(name)-\(world.activity.proposals)", kind: kind, payload: payload, createdAt: Date(),
            isAlwaysSigned: signed)
        world.approvals.waiting.append(made)
        return made
    }

    /// The email as the gate stores it: canonical JSON, its keys in order.
    private static func marinaEmail(price: String) -> String {
        let body = "Hi there,\n\nSlip 22 is fine at \(price) a month from January. Please send the new lease and I'll sign it.\n\nSam"
        return #"{"args":{"body":\#(ApprovalChallenge.quoted(body)),"subject":"Slip 22 for next year","to":["office@harbormarina.example.com"]},"connector":"gmail","kind":"email.send"}"#
    }
}
