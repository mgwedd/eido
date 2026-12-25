import CryptoKit
import Foundation

/// The demo's gate: proposals that wait, each with its exact payload, hash and single-use nonce, and
/// what becomes of them. It refuses what the real one refuses: a nonce that is not the latest, a
/// proposal that was already decided, a batch of anything but the owner's own to-dos, and a tap for
/// what has to be signed.
enum DemoApprovals {
    struct Proposal {
        let id: String
        let kind: String
        /// What the gate stores and hashes.
        let payload: String
        let createdAt: Date
        var title: String?
        var documentIds: [String] = []
        var rationale: String?
        /// Claude asked for it, so the gate writes the rationale.
        var isFromGate = false
        var editedFrom: String?
        var todoId: String?
        /// A tap is never enough for it, whatever its kind.
        var isAlwaysSigned = false
        /// The nonce of the latest preparation. Each one replaces the one before.
        var nonce: String?

        var hash: String { ApprovalChallenge.hash(of: payload) }
        var isBatchable: Bool { kind.hasPrefix("things.") || kind.hasPrefix("apple.") }
        var needsFace: Bool { isAlwaysSigned || !DemoApprovals.tapped.contains(kind) }

        /// When a new event would be, for the day to show it as proposed.
        var event: JSONValue? {
            guard kind == "calendar.create" || kind == "apple.event_create",
                  let args = (try? StrictJSON.parse(payload))?["args"],
                  let start = args["start"], let end = args["end"], let allDay = args["allDay"]
            else { return nil }
            return ["start": start, "end": end, "allDay": allDay]
        }
    }

    /// One the owner decided, for the rest of the demo to tell about.
    struct Decided {
        let proposal: Proposal
        let isApproved: Bool
        let reason: String?
        let at: Date
    }

    struct State {
        var waiting: [Proposal]
        var decided: [Decided] = []
        /// The nonces that went along with the copy on the iPhone, by proposal. Opening a card ends none.
        fileprivate var carried: [String: String] = [:]
        fileprivate var count = 0
        /// The mailbox answers from the second time it is asked, so an approval that waits for it shows.
        fileprivate var isMailboxAsleep = true

        init(now: Date) { waiting = DemoApprovals.proposals(now: now) }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/gate/approvals") {
            return .ok([
                "intents": .array(world.approvals.waiting.map(summary)),
                "total": .number(Double(world.approvals.waiting.count)),
            ])
        }
        if request.matches("POST", "/api/gate/approvals/batch/decision") { return decideBatch(request, &world) }
        if request.matches("POST", "/api/gate/intents/tap") { return tapSeveral(request, &world) }
        if request.matches("POST", "/api/gate/approvals/*/nonce") {
            return changing(request, &world) { proposal, world in
                .ok(prepare(proposal, &world))
            }
        }
        if request.matches("POST", "/api/gate/approvals/*/decision") {
            return changing(request, &world) { proposal, world in decide(proposal, request.body, &world) }
        }
        if request.matches("POST", "/api/gate/approvals/*/edit") {
            return changing(request, &world) { proposal, world in edit(proposal, request.body, &world) }
        }
        if request.matches("GET", "/api/core/things/todos") { return todos(request) }
        if request.matches("GET", "/api/core/documents"), let ids = request.query["ids"] { return documents(ids, world) }
        if request.matches("POST", "/api/core/extractions/*/confirm") { return confirmValue(request, world) }
        return nil
    }

    // MARK: - What waits

    /// The moments the proposals are written around.
    private struct Days {
        let now: Date
        let calendar = Calendar.current

        var thursday: Date {
            calendar.nextDate(
                after: calendar.startOfDay(for: now), matching: DateComponents(weekday: 5),
                matchingPolicy: .nextTime) ?? now
        }

        /// "2027-01-07" for tomorrow, as Things writes a day.
        var tomorrow: String {
            let day = calendar.date(byAdding: .day, value: 1, to: now) ?? now
            let parts = calendar.dateComponents([.year, .month, .day], from: day)
            return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
        }

        func at(_ hour: Int, _ minute: Int, on day: Date) -> JSONValue {
            demoStamp(calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day) ?? day)
        }

        func ago(minutes: Double) -> Date { now.addingTimeInterval(-minutes * 60) }
    }

    private static func proposals(now: Date) -> [Proposal] {
        let days = Days(now: now)
        return [
            email(days), event(days), todo(days), schedule(days), long(days), confirm(days), guest(days),
            cancelled(days), trash(days), reminder(days), alike(days),
        ]
    }

    private static func email(_ days: Days) -> Proposal {
        let args: JSONValue = [
            "to": ["ada@example.com"], "cc": ["kai@example.org"],
            "subject": "Slides for the Thursday workshop",
            "body": "Hi Ada,\n\nThe slides are ready. There are 24 of them, one for each seat, and the last three are the exercise.\n\nI'll bring the printed copies on Thursday morning.\n\nSam",
        ]
        let domains: JSONValue = [
            ["domain": "example.com", "kind": "business"], ["domain": "example.org", "kind": "personal"],
        ]
        let payload: JSONValue = [
            "kind": "email.send", "connector": "gmail", "from": "sam@example.com", "recipientDomains": domains,
            "args": args,
        ]
        return Proposal(
            id: "demo-email", kind: "email.send", payload: canonical(payload), createdAt: days.ago(minutes: 190),
            documentIds: ["demo-mail-workshop", "demo-doc-room"],
            isFromGate: true)
    }

    /// What the gate writes on everything a remote assistant proposes.
    private static let asked = "Proposed by Claude through the eido connector. Approve only if you asked for it."
    private static let firstEmail =
        "You haven't approved a new email to someone it goes to before. Once this one is sent, later emails to the business addresses in To may go without asking."

    private static func event(_ days: Days) -> Proposal {
        let args: JSONValue = [
            "entity": "personal", "title": "Slip 22 walk-through", "start": days.at(11, 30, on: days.thursday),
            "end": days.at(12, 30, on: days.thursday), "allDay": false, "location": "Harbor Marina, dock C",
            "guests": ["office@harbormarina.example.com"],
        ]
        return Proposal(
            id: "demo-event", kind: "calendar.create", payload: canonical(["kind": "calendar.create", "args": args]),
            createdAt: days.ago(minutes: 95), documentIds: ["demo-mail-marina"],
            rationale: "The marina asked to walk the slip with you before the lease renews.")
    }

    private static func todo(_ days: Days) -> Proposal {
        let args: JSONValue = [
            "title": "Print the workshop handouts", "when": .string(days.tomorrow),
            "notes": "24 copies, double sided", "tags": ["Workshop"],
        ]
        return Proposal(
            id: "demo-todo", kind: "things.add_todo", payload: canonical(["kind": "things.add_todo", "args": args]),
            createdAt: days.ago(minutes: 60), title: "Print the workshop handouts",
            documentIds: ["demo-mail-workshop"], rationale: "Ada's email says there are 24 seats.")
    }

    private static func schedule(_ days: Days) -> Proposal {
        let args: JSONValue = ["id": "demo-things-winter", "when": "tomorrow"]
        return Proposal(
            id: "demo-todo-2", kind: "things.schedule_todo",
            payload: canonical(["kind": "things.schedule_todo", "args": args]), createdAt: days.ago(minutes: 58),
            todoId: "demo-things-winter")
    }

    private static func long(_ days: Days) -> Proposal {
        let args: JSONValue = [
            "to": ["office@harbormarina.example.com"], "subject": "Slip 22: questions before I renew",
            "body": .string(longLetter),
        ]
        return Proposal(
            id: "demo-long", kind: "email.send",
            payload: canonical(["kind": "email.send", "connector": "gmail", "args": args]),
            createdAt: days.ago(minutes: 40), documentIds: ["demo-doc-lease", "demo-doc-insurance"],
            rationale: "You asked for a full list of questions about the lease.")
    }

    /// Adds someone to an event, who is then sent all of it.
    private static func guest(_ days: Days) -> Proposal {
        let args: JSONValue = ["eventUid": "demo-dinner", "guests": ["ada@example.com", "rosa@example.net"]]
        return Proposal(
            id: "demo-guest", kind: "calendar.edit", payload: canonical(["kind": "calendar.edit", "args": args]),
            createdAt: days.ago(minutes: 18), rationale: "Ada asked whether Rosa can come too.")
    }

    private static func cancelled(_ days: Days) -> Proposal {
        Proposal(
            id: "demo-cancel", kind: "calendar.delete",
            payload: canonical(["kind": "calendar.delete", "args": ["eventUid": "demo-sail"]]),
            createdAt: days.ago(minutes: 16), rationale: "The forecast for that afternoon is 35 knots.")
    }

    private static func trash(_ days: Days) -> Proposal {
        Proposal(
            id: "demo-trash", kind: "email.trash",
            payload: canonical(["kind": "email.trash", "connector": "gmail", "args": ["messageIds": ["demo-19a4"]]]),
            createdAt: days.ago(minutes: 14), rationale: "You said that you keep slip 22 over the winter.")
    }

    private static func reminder(_ days: Days) -> Proposal {
        Proposal(
            id: "demo-reminder", kind: "apple.reminder_complete",
            payload: canonical(["kind": "apple.reminder_complete", "args": ["id": "demo-rem-7"]]),
            createdAt: days.ago(minutes: 12), rationale: "The marina wrote that the pump is fixed.")
    }

    /// An address that is easy to take for the marina's.
    private static func alike(_ days: Days) -> Proposal {
        let args: JSONValue = [
            "to": [.string("office@\(alikeDomain)")], "subject": "Slip 22: new bank details",
            "body": "Hello,\n\nThanks for the new details. Which month do they start with?\n\nSam",
        ]
        let payload: JSONValue = [
            "kind": "email.send", "connector": "gmail", "from": "sam@example.com",
            "recipientDomains": [["domain": .string(alikeDomain), "kind": "business"]], "args": args,
        ]
        return Proposal(
            id: "demo-alike", kind: "email.send", payload: canonical(payload), createdAt: days.ago(minutes: 10),
            isFromGate: true)
    }

    private static let alikeWarning = "Someone it goes to has a domain that looks like another one you know."
    private static let alikeDomain = "harborrnarina.example.com"

    private static func confirm(_ days: Days) -> Proposal {
        let source: JSONValue = ["docSha256": "demo-doc-lease", "page": 2, "line": 14, "start": 0, "end": 7]
        let args: JSONValue = [
            "extractionId": "demo-extraction", "field": "amount",
            "value": ["raw": "$412.80", "typed": ["amount_minor": 41_280, "currency": "USD"]],
            "source": source, "confidence": 0.71, "threshold": 0.85,
            "documentTitle": "Slip 22 lease.pdf", "documentSource": "pdf",
        ]
        return Proposal(
            id: "demo-confirm", kind: "confirm.field", payload: canonical(["kind": "confirm.field", "args": args]),
            createdAt: days.ago(minutes: 20), title: "Slip 22 lease.pdf amount: $412.80",
            documentIds: ["demo-doc-lease"])
    }

    private static let longLetter = [
        "Hello,",
        "I would like to renew the lease for slip 22, which runs out at the end of October. Before I sign I have a few questions, and I would rather ask them all at once than send you six emails.",
        "First, the monthly fee. The draft says $412.80, and last year it was $398. Is the difference the new power pedestal, or did the base rate change? If it is the pedestal, I would like to know whether I can go without it over the winter, when the boat is out of the water.",
        "Second, the notice period. The old lease asked for 30 days and the draft asks for 60. I can live with 60, but only if it works both ways. As it reads now, you can end the lease with 30 days and I need 60.",
        "Third, insurance. Page 3 asks for liability cover of at least $300,000. Mine is with Gale Mutual, runs to June 30 and is well above that. Do you need the full policy, or is the certificate enough? I would rather send only the certificate.",
        "Fourth, winter storage. Last year the yard moved the boat twice, and the second time the cover tore. I would like the lease to say that you call me before she is moved, unless there is a storm warning. A text message is fine.",
        "Fifth, guests. A friend may stay aboard for two nights in July. The draft says no overnight guests without written permission. Could this email count as asking, and your answer as the permission?",
        "Last, the parking pass. I still have the blue one from last season. Tell me if I need to bring it in for a new one.",
        "If all of this is fine with you, send me the final version and I will sign it this week. If something needs talking through, I can come by the office any weekday after four.",
        "Thank you for looking after the boat through the storm in September. I know that was a long night for all of you.",
        "Sam",
    ].joined(separator: "\n\n")

    // MARK: - The routes

    private static func summary(_ proposal: Proposal) -> JSONValue {
        var row: [String: JSONValue] = [
            "id": .string(proposal.id), "kind": .string(proposal.kind), "tier": "approval", "state": "pending",
            "origin": "reactive", "createdAt": demoStamp(proposal.createdAt),
        ]
        row["title"] = (proposal.title ?? named(proposal)).map(JSONValue.string)
        row["editedFrom"] = proposal.editedFrom.map(JSONValue.string)
        row["thingsTodoId"] = proposal.todoId.map(JSONValue.string)
        row["rationaleFrom"] = proposal.isFromGate ? "gate" : nil
        row["payloadHash"] = .string(proposal.hash)
        row["event"] = proposal.event
        row["confirm"] = proposal.needsFace ? "passkey" : "tap"
        if proposal.isBatchable { row["batchEligible"] = true }
        return .object(row)
    }

    /// An email by who it goes to, as the gate names it.
    private static func named(_ proposal: Proposal) -> String? {
        guard proposal.kind == "email.send",
              let to = (try? StrictJSON.parse(proposal.payload))?["args"]?["to"]?.strings, let first = to.first
        else { return nil }
        return "Email to \(first)" + (to.count == 1 ? "" : " and \(to.count - 1) more")
    }

    /// Finds the proposal a path names, among those that still wait.
    private static func changing(
        _ request: DemoRequest, _ world: inout DemoWorld, _ change: (Proposal, inout DemoWorld) -> DemoReply
    ) -> DemoReply {
        let id = request.path[3]
        guard let proposal = world.approvals.waiting.first(where: { $0.id == id }) else {
            let isDecided = world.approvals.decided.contains { $0.proposal.id == id }
            return isDecided ? refuse(409, "already_decided") : refuse(404, "not_found")
        }
        return change(proposal, &world)
    }

    /// An error as the gate sends one: the code is at the top, not inside `error` as core has it.
    private static func refuse(_ status: Int, _ code: String, _ more: [String: JSONValue] = [:]) -> DemoReply {
        var body: [String: JSONValue] = ["code": .string(code), "message": "The demo could not do that."]
        body.merge(more) { _, new in new }
        return DemoReply(status: status, body: DemoReply.ok(.object(body)).body)
    }

    static func prepare(_ proposal: Proposal, _ world: inout DemoWorld) -> JSONValue {
        world.approvals.count += 1
        let seed = Data("demo nonce \(world.approvals.count) \(proposal.id)".utf8)
        let nonce = Base64URL.encode(Data(SHA256.hash(data: seed)))
        if let index = world.approvals.waiting.firstIndex(where: { $0.id == proposal.id }) {
            world.approvals.waiting[index].nonce = nonce
        }
        var prepared: [String: JSONValue] = [
            "intentId": .string(proposal.id), "kind": .string(proposal.kind),
            "party": proposal.isFromGate ? "claude" : "eido", "origin": "reactive", "state": "pending",
            "payload": .string(proposal.payload), "payloadHash": .string(proposal.hash), "nonce": .string(nonce),
            "documentIds": .array(proposal.documentIds.map(JSONValue.string)),
        ]
        prepared["editedFrom"] = proposal.editedFrom.map(JSONValue.string)
        if proposal.isFromGate {
            let warning = caution(proposal)
            prepared["rationaleFrom"] = "gate"
            prepared["rationale"] = .string([asked, warning].compactMap { $0 }.joined(separator: " "))
            prepared["warning"] = warning.map(JSONValue.string)
        } else {
            prepared["rationale"] = proposal.rationale.map(JSONValue.string)
        }
        prepared["confirm"] = proposal.needsFace ? "passkey" : "tap"
        if var said = about(proposal, &world) {
            said["version"] = 1
            prepared["about"] = .object(said)
        }
        return .object(prepared)
    }

    /// The proposals as they go along with the copy on the iPhone, each with a nonce of its own.
    static func carry(_ ids: [String], _ world: inout DemoWorld) -> [JSONValue] {
        ids.compactMap { id in
            guard let proposal = world.approvals.waiting.first(where: { $0.id == id }) else { return nil }
            let prepared = prepare(proposal, &world)
            world.approvals.carried[id] = prepared["nonce"]?.string
            return prepared
        }
    }

    // MARK: - What the gate says beside the payload

    /// What the gate warns of in an email that Claude asked for. Sam wrote to the marina before.
    private static func caution(_ proposal: Proposal) -> String? {
        let to = (try? StrictJSON.parse(proposal.payload))?["args"]?["to"]?.strings ?? []
        if to.contains(where: { $0.hasSuffix("@\(alikeDomain)") }) { return alikeWarning }
        return to.allSatisfy { $0.hasSuffix("@harbormarina.example.com") } ? nil : firstEmail
    }

    /// What an id in the payload names, and the gate's own sentences, worked out again each time.
    private static func about(_ proposal: Proposal, _ world: inout DemoWorld) -> [String: JSONValue]? {
        guard let args = (try? StrictJSON.parse(proposal.payload))?["args"]?.members else { return nil }
        switch proposal.kind {
        case "calendar.create":
            guard args["guests"]?.items?.isEmpty == false else { return nil }
            return ["event": ["sent": seen(args)]]
        case "calendar.edit", "calendar.delete":
            guard let uid = args["eventUid"]?.string, let stored = events(Days(now: world.now))[uid] else {
                return missing("eido no longer has this event, so it can't say which one it is and can't change it.")
            }
            guard proposal.kind == "calendar.edit" else {
                return [
                    "event": ["now": seen(stored)], "notes": [note("Each guest gets an email that it is cancelled.")],
                ]
            }
            let changed = stored.merging(args) { _, new in new }
            let before = stored["guests"]?.strings ?? []
            let after = changed["guests"]?.strings ?? []
            var event: [String: JSONValue] = ["now": seen(stored), "sent": seen(changed)]
            let joins = after.filter { !before.contains($0) }
            let leaves = before.filter { !after.contains($0) }
            if !joins.isEmpty { event["joins"] = .array(joins.map(JSONValue.string)) }
            if !leaves.isEmpty { event["leaves"] = .array(leaves.map(JSONValue.string)) }
            guard !after.isEmpty else { return ["event": .object(event)] }
            let whole = "Each guest gets the whole event by email: its title, place, notes and time."
            return ["event": .object(event), "notes": [note(whole)]]
        case "email.trash":
            guard !world.approvals.isMailboxAsleep else {
                world.approvals.isMailboxAsleep = false
                return missing("eido can't read this email right now, so it can't say which one it is.")
            }
            return ["emails": [[
                "id": "demo-19a4", "subject": "Winter storage, last places", "date": demoStamp(world.at(8, day: -3)),
                "from": "Cove Boatyard <hello@coveboatyard.example.com>",
            ]]]
        case "apple.reminder_complete":
            return ["reminder": [
                "title": "Ask about the bilge pump", "list": "Boat", "due": demoStamp(world.at(17, day: 1)),
            ]]
        case "email.send":
            let to = args["to"]?.strings ?? []
            if to.contains(where: { $0.hasSuffix("@\(alikeDomain)") }) {
                let words = "\(alikeDomain) looks like harbormarina.example.com, which you know, but it is another address."
                return ["notes": [note(words, warns: true)]]
            }
            guard proposal.isFromGate, let words = caution(proposal) else { return nil }
            return ["notes": [note(words, warns: true)]]
        default: return nil
        }
    }

    private static func note(_ text: String, warns: Bool = false) -> JSONValue {
        ["text": .string(text), "warns": .bool(warns)]
    }

    private static func missing(_ text: String) -> [String: JSONValue] {
        ["missing": ["text": .string(text), "waits": true]]
    }

    /// The events eido made that a proposal here is about.
    private static func events(_ days: Days) -> [String: [String: JSONValue]] {
        [
            "demo-dinner": [
                "entity": "personal", "category": "friends", "title": "Dinner after the workshop",
                "start": days.at(19, 0, on: days.thursday), "end": days.at(21, 30, on: days.thursday), "allDay": false,
                "location": "Kai's place, 5 Elm Street", "description": "The street door code is 4412. Bring the good bread.",
                "guests": ["ada@example.com"],
            ],
            "demo-sail": [
                "entity": "personal", "title": "Afternoon sail", "start": days.at(14, 0, on: days.thursday),
                "end": days.at(17, 0, on: days.thursday), "allDay": false, "location": "Harbor Marina, slip 22",
                "guests": ["ada@example.com", "kai@example.org"],
            ],
        ]
    }

    /// An event as its guests get it: the gate puts the calendar and the category before the title.
    private static func seen(_ event: [String: JSONValue]) -> JSONValue {
        let kept = ["start", "end", "allDay", "location", "description", "guests"]
        var sent = event.filter { kept.contains($0.key) }
        let place = [event["entity"]?.string, event["category"]?.string].compactMap { $0 }.joined(separator: " - ")
        sent["title"] = .string("[\(place)] \(event["title"]?.string ?? "")")
        if sent["guests"] == nil { sent["guests"] = [] }
        return .object(sent)
    }

    /// The kinds the gate takes a tap for: eido can undo them and nobody else is told.
    fileprivate static let tapped: Set<String> = [
        "email.draft", "email.label", "email.archive", "email.markRead", "file.create", "file.rename", "file.move",
        "things.add_todo", "things.update_todo", "things.schedule_todo", "things.complete_todo", "things.cancel_todo",
        "things.add_project", "confirm.field",
    ]

    private static func settle(_ proposal: Proposal, isApproved: Bool, reason: String?, _ world: inout DemoWorld) {
        world.approvals.waiting.removeAll { $0.id == proposal.id }
        world.approvals.decided.append(Decided(proposal: proposal, isApproved: isApproved, reason: reason, at: Date()))
        if isApproved {
            world.activity.approved(proposal.id, did(proposal.kind), title: proposal.title, at: Date())
        } else {
            world.activity.rejected(proposal.id, title: proposal.title, reason: reason, at: Date())
        }
    }

    /// What the record says of a change that ran, in the gate's words.
    private static func did(_ kind: String) -> String {
        switch kind {
        case "email.send": "Sent an email"
        case "email.draft": "Saved an email draft in Gmail"
        case "email.trash": "Moved an email to the trash in Gmail"
        case "calendar.create": "Sent a calendar invitation"
        case "calendar.edit": "Changed a calendar event"
        case "calendar.delete": "Cancelled a calendar event"
        case "apple.reminder_complete": "Completed a reminder in Apple Reminders"
        case "things.add_todo": "Added a to-do in Things"
        case "things.schedule_todo": "Scheduled a to-do in Things"
        case "confirm.field": "Confirmed a value"
        default: "Made a change you approved"
        }
    }

    private static func decide(_ proposal: Proposal, _ body: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard body["intentId"]?.string == proposal.id else { return refuse(400, "invalid_request") }
        if body["decision"]?.string == "rejected" {
            settle(proposal, isApproved: false, reason: body["reasonCode"]?.string, &world)
            return .ok(["intentId": .string(proposal.id), "state": "rejected"])
        }
        // A read value is confirmed without a signature. Everything else needs one over the last nonce.
        if proposal.kind == "confirm.field" {
            settle(proposal, isApproved: true, reason: nil, &world)
            return .ok(["intentId": .string(proposal.id), "state": "approved", "nudge": false])
        }
        let known = [proposal.nonce, world.approvals.carried[proposal.id]].compactMap { $0 }
        guard let nonce = body["nonce"]?.string, known.contains(nonce), body["assertion"]?.members != nil else {
            return refuse(403, "verification_failed")
        }
        settle(proposal, isApproved: true, reason: nil, &world)
        return .ok(["intentId": .string(proposal.id), "state": "approved", "nudge": false, "execution": "executed"])
    }

    /// What core says to a value: the owner's own is taken, and the one shown only while it is the one
    /// the card has.
    private static func confirmValue(_ request: DemoRequest, _ world: DemoWorld) -> DemoReply {
        let cards = world.approvals.waiting.compactMap { (try? StrictJSON.parse($0.payload))?["args"] }
        guard let card = cards.first(where: {
            $0["extractionId"]?.string == request.path[3] && $0["field"] == request.body["field"]
        }) else { return .refuse(404, "not_found") }
        if request.body["value"] == nil {
            guard let shown = request.body["shown"] else { return .refuse(422, "invalid") }
            guard shown == card["value"] else { return .refuse(409, "value_changed") }
        }
        return .ok(["ok": true, "confirmedAt": demoStamp(Date()), "extractionConfirmed": true])
    }

    private static func decideBatch(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply {
        let items = request.body["items"]?.items ?? []
        guard (2...10).contains(items.count), request.body["assertion"]?.members != nil else {
            return refuse(400, "invalid_request")
        }
        var proposals: [Proposal] = []
        for item in items {
            let id = item["intentId"]?.string ?? ""
            func stop(_ reason: String) -> DemoReply {
                refuse(409, "batch_refused", ["reason": .string(reason), "intentId": .string(id)])
            }
            guard !proposals.contains(where: { $0.id == id }) else { return stop("duplicate") }
            guard let proposal = world.approvals.waiting.first(where: { $0.id == id }) else { return stop("not_pending") }
            guard proposal.isBatchable else { return stop("ineligible") }
            guard let nonce = proposal.nonce, item["nonce"]?.string == nonce else { return stop("stale") }
            proposals.append(proposal)
        }
        return approve(proposals, &world)
    }

    /// Each names the hash of what was shown. All of them take a tap, or none is approved.
    private static func tapSeveral(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply {
        let items = request.body["items"]?.items ?? []
        guard (1...50).contains(items.count) else { return refuse(400, "invalid_request") }
        var proposals: [Proposal] = []
        for item in items {
            let id = item["intentId"]?.string ?? ""
            func stop(_ reason: String) -> DemoReply {
                refuse(409, "batch_refused", ["reason": .string(reason), "intentId": .string(id)])
            }
            guard !proposals.contains(where: { $0.id == id }) else { return stop("duplicate") }
            guard let proposal = world.approvals.waiting.first(where: { $0.id == id }) else { return stop("not_pending") }
            guard !proposal.needsFace else { return stop("ineligible") }
            guard item["payloadHash"]?.string == proposal.hash else { return stop("changed") }
            proposals.append(proposal)
        }
        return approve(proposals, &world)
    }

    private static func approve(_ proposals: [Proposal], _ world: inout DemoWorld) -> DemoReply {
        for proposal in proposals { settle(proposal, isApproved: true, reason: nil, &world) }
        let results = proposals.map { proposal -> JSONValue in
            ["intentId": .string(proposal.id), "execution": "executed"]
        }
        return .ok(["state": "approved", "nudge": false, "items": .array(results)])
    }

    /// An edit is a new proposal of the same kind. The one it came from is turned down.
    private static func edit(_ proposal: Proposal, _ body: JSONValue, _ world: inout DemoWorld) -> DemoReply {
        guard let intent = body["intent"], intent["kind"]?.string == proposal.kind, let args = intent["args"],
              args.members != nil else { return refuse(422, "invalid_request") }
        settle(proposal, isApproved: false, reason: "edited", &world)
        world.approvals.count += 1
        let edited = Proposal(
            id: "demo-edit-\(world.approvals.count)", kind: proposal.kind, payload: canonical(intent), createdAt: Date(),
            title: proposal.title == nil ? nil : args["title"]?.string ?? proposal.title,
            documentIds: proposal.documentIds, rationale: proposal.rationale, isFromGate: proposal.isFromGate,
            editedFrom: proposal.id, todoId: proposal.todoId, isAlwaysSigned: proposal.isAlwaysSigned)
        world.approvals.waiting.append(edited)
        return .ok(prepare(edited, &world))
    }

    // MARK: - Names

    private static func todos(_ request: DemoRequest) -> DemoReply {
        let known = ["demo-things-winter": "Order the winter cover"]
        let asked = (request.query["ids"] ?? "").split(separator: ",").map(String.init)
        let found = asked.compactMap { id -> JSONValue? in
            guard let title = known[id] else { return nil }
            return ["id": .string(id), "title": .string(title), "status": "open"]
        }
        return .ok(["todos": .array(found)])
    }

    private static func documents(_ ids: String, _ world: DemoWorld) -> DemoReply {
        let known = [
            "demo-mail-workshop": ("Thursday workshop", "gmail", "message/rfc822"),
            "demo-mail-marina": ("Slip 22, before you renew", "gmail", "message/rfc822"),
            "demo-doc-room": ("Room booking.pdf", "files", "application/pdf"),
            "demo-doc-insurance": ("Boat insurance.pdf", "files", "application/pdf"),
            "demo-doc-lease": ("Slip 22 lease.pdf", "files", "application/pdf"),
        ]
        let found = ids.split(separator: ",").compactMap { part -> JSONValue? in
            let id = String(part)
            guard let (name, source, mime) = known[id] else { return nil }
            return [
                "sha256": .string(id), "name": .string(name), "source": .string(source), "sourceRef": .string(id),
                "mime": .string(mime), "type": .null, "typeSource": .null,
                "entity": ["id": "personal", "kind": "personal", "name": "Personal", "tag": "personal"],
                "ingestedAt": demoStamp(world.now), "occurredAt": .null, "keyFacts": [],
            ]
        }
        return .ok(["documents": .array(found), "nextOffset": .null])
    }

    // MARK: - The payload text

    /// JSON as RFC 8785 writes it, which is what the gate stores and hashes: keys in order, no
    /// spaces, and slashes left alone.
    static func canonical(_ value: JSONValue) -> String {
        switch value {
        case .null: return "null"
        case .bool(let flag): return flag ? "true" : "false"
        case .number(let number):
            let isWhole = number.rounded() == number && abs(number) < 9_007_199_254_740_992
            return isWhole ? String(Int64(number)) : "\(number)"
        case .string(let text): return ApprovalChallenge.quoted(text)
        case .array(let items): return "[\(items.map(canonical).joined(separator: ","))]"
        case .object(let members):
            let pairs = members.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
                .map { "\(ApprovalChallenge.quoted($0.key)):\(canonical($0.value))" }
            return "{\(pairs.joined(separator: ","))}"
        }
    }
}
