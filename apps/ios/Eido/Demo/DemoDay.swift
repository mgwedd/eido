import Foundation

/// The demo's day, bills and replies: a workshop on Thursday, a boat in slip 22, and mail about both.
enum DemoDay {
    struct State {
        /// Bills and dates that were settled, and replies taken off the list, by id.
        fileprivate var settled: Set<Int> = [Self.returned]
        /// The marina's reply has a draft saved in the mail.
        fileprivate var isDrafted = false
        fileprivate static let returned = 106

        init(now: Date) {}
    }

    private enum Id {
        static let rent = 101, room = 102, insurance = 103, lease = 104, notice = 105, projector = 106
        static let ada = 201, kai = 202, marina = 203, proof = 204
        static let extraction = 7
        static let draft = "demo-draft-marina"
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        if request.matches("GET", "/api/core/today/events") { return .ok(events(request.query["day"], world)) }
        if request.matches("GET", "/api/core/today/due-soon") { return .ok(dueSoon(world)) }
        if request.matches("GET", "/api/core/brief/latest") { return .ok(brief(&world)) }
        if request.matches("POST", "/api/core/extractions/confirm-card") { return confirmCard(request, &world) }
        if request.matches("GET", "/api/core/obligations") { return .ok(obligations(request, world)) }
        if request.matches("POST", "/api/core/obligations/*/*") { return change(request, &world) }
        if request.matches("GET", "/api/core/mail") { return .ok(mail(&world)) }
        if request.matches("GET", "/api/core/replies/prepared") { return .ok(prepared(request)) }
        if request.matches("POST", "/api/core/replies/draft") { return draft(request, &world) }
        return nil
    }

    // MARK: The calendar

    /// What is on a day, by its name, or today. The demo's copy on the iPhone holds the same days.
    static func events(_ asked: String?, _ world: DemoWorld) -> JSONValue {
        if let asked, asked != day(0, world) { return otherDay(asked, world) }
        // The day is built around the hour the demo opens, so there is always something ahead.
        let hour = min(max(Calendar.current.component(.hour, from: world.now), 7), 14)
        let plan: [(title: String, start: Int, length: Int)] = [
            ("Morning swim", -60, 30),
            ("Workshop call with Ada", 60, 60), ("Boiler visit", 90, 60), ("Parcel pickup", 105, 30),
            ("Check-in", 180, 20), ("Budget", 200, 25), ("Call with the yard", 225, 15), ("Planning", 240, 30),
            ("Dentist", 330, 60), ("Dinner with Kai", 420, 90),
        ]
        var list: [JSONValue] = [event(
            0, "Harbor open day", from: world.at(0), to: world.at(0, day: 1), allDay: true)]
        for (index, item) in plan.enumerated() {
            let start = world.at(hour, item.start)
            list.append(event(
                index + 1, item.title, from: start, to: start.addingTimeInterval(Double(item.length) * 60),
                allDay: false))
        }
        return [
            "timezone": .string(TimeZone.current.identifier), "date": .string(day(0, world)),
            "appleCalendarAvailable": true, "events": .array(list),
        ]
    }

    /// Another day in the next two weeks: the workshop is on every Thursday, and the rest are free of
    /// anything the demo knows.
    private static func otherDay(_ asked: String, _ world: DemoWorld) -> JSONValue {
        let offset = (1...14).first { day($0, world) == asked }
        let isThursday = offset.map { Calendar.current.component(.weekday, from: world.at(12, day: $0)) == 5 } ?? false
        var list: [JSONValue] = []
        if let offset, isThursday {
            list = [
                event(20, "Workshop", from: world.at(10, day: offset), to: world.at(12, day: offset), allDay: false),
                event(21, "Lunch with Kai", from: world.at(13, day: offset), to: world.at(14, day: offset), allDay: false),
            ]
        }
        var answer: [String: JSONValue] = [
            "timezone": .string(TimeZone.current.identifier), "date": .string(asked),
            "appleCalendarAvailable": .bool(offset != nil), "events": .array(list),
        ]
        if offset == nil { answer["unavailableCause"] = "not_synced" }
        return .object(answer)
    }

    private static func event(_ id: Int, _ title: String, from: Date, to: Date, allDay: Bool) -> JSONValue {
        [
            "id": .string("demo-day-\(id)"), "title": .string(title), "start": demoStamp(from), "end": demoStamp(to),
            "allDay": .bool(allDay),
        ]
    }

    // MARK: Bills and dates

    private struct Bill {
        let id: Int
        let action: String
        let party: String?
        let due: Int
        let document: String
        let title: String
        var direction: String?
        var cents: Int?
        var paid: JSONValue?
    }

    private static func bills(_ world: DemoWorld) -> [Bill] {
        let paid: JSONValue = [
            "amountCents": 9600, "currency": "USD", "payee": "GALE MUTUAL INS", "paidOn": .string(day(-1, world)),
        ]
        return [
            Bill(id: Id.rent, action: "Pay the rent for slip 22", party: "Harbor Marina", due: -2,
                 document: "demo-doc-lease", title: "Slip 22 lease.pdf", cents: 41_280),
            Bill(id: Id.projector, action: "Return the projector", party: "Ada Moreau", due: -1,
                 document: "demo-mail-workshop", title: "Thursday workshop"),
            Bill(id: Id.room, action: "Confirm the room", party: "Ada Moreau", due: 0,
                 document: "demo-doc-room", title: "Room booking.pdf"),
            Bill(id: Id.lease, action: "Sign the lease for slip 22", party: "Harbor Marina", due: 1,
                 document: "demo-doc-lease", title: "Slip 22 lease.pdf"),
            Bill(id: Id.insurance, action: "Pay the boat insurance", party: "Gale Mutual", due: 3,
                 document: "demo-doc-insurance", title: "Boat insurance.pdf", cents: 9600, paid: paid),
            Bill(id: Id.notice, action: "Last day to give notice on slip 22", party: "Harbor Marina", due: 24,
                 document: "demo-doc-lease", title: "Slip 22 lease.pdf"),
            Bill(id: Id.proof, action: "Waiting on Gale Mutual: Proof of cover", party: "Gale Mutual", due: -3,
                 document: "demo-doc-insurance", title: "Proof of cover", direction: "waiting"),
        ]
    }

    private static func json(_ bill: Bill, _ world: DemoWorld) -> [String: JSONValue] {
        var entry: [String: JSONValue] = [
            "id": number(bill.id), "action": .string(bill.action), "party": text(bill.party),
            "dueAt": .string(day(bill.due, world)), "direction": text(bill.direction),
            "status": .string(world.day.settled.contains(bill.id) ? "done" : "open"),
            "entity": ["id": "demo-personal", "name": "Personal", "tag": "me", "kind": "personal"],
            "source": [
                "documentId": .string(bill.document), "title": .string(bill.title), "span": ["start": 0, "end": 1],
                "occurredAt": demoStamp(world.at(9, 0, day: -8)),
            ],
        ]
        if let cents = bill.cents { entry["amount"] = ["amountCents": number(cents), "currency": "USD"] }
        if let paid = bill.paid, !world.day.settled.contains(bill.id) { entry["looksPaid"] = paid }
        return entry
    }

    private static func dueSoon(_ world: DemoWorld) -> JSONValue {
        let open = bills(world).filter { !world.day.settled.contains($0.id) }
        return [
            "timezone": .string(TimeZone.current.identifier), "fromDate": .string(day(0, world)),
            "throughDate": .string(day(89, world)), "entries": .array(open.map { .object(json($0, world)) }),
            "nextOffset": .null,
        ]
    }

    private static func obligations(_ request: DemoRequest, _ world: DemoWorld) -> JSONValue {
        let rows = bills(world).filter { bill in
            if let id = request.query["id"] { return id == String(bill.id) }
            if request.query["status"] == "open", world.day.settled.contains(bill.id) { return false }
            if let direction = request.query["direction"] { return bill.direction == direction }
            return true
        }
        return ["obligations": .array(rows.map { .object(json($0, world)) }), "nextOffset": .null]
    }

    /// `done` and `resolve` close an open one, `reopen` opens a closed one.
    private static func change(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply {
        let known = bills(world).map(\.id) + [Id.ada, Id.kai, Id.marina]
        guard request.path.count == 5, let id = Int(request.path[3]), known.contains(id) else {
            return .refuse(404, "not_found")
        }
        let isSettled = world.day.settled.contains(id)
        switch request.path[4] {
        case "done", "resolve":
            guard !isSettled else { return .refuse(409, "invalid_transition") }
            world.day.settled.insert(id)
            return .ok(["id": number(id), "status": "done"])
        case "reopen":
            guard isSettled else { return .refuse(409, "invalid_transition") }
            world.day.settled.remove(id)
            return .ok(["id": number(id), "status": "open"])
        default:
            return .refuse(404, "not_found")
        }
    }

    // MARK: The brief

    private static func brief(_ world: inout DemoWorld) -> JSONValue {
        let made = min(world.at(7, 2), world.now)
        var lines: [JSONValue] = []
        if !world.day.settled.contains(Id.rent) {
            lines.append(line("overdue", "The rent for slip 22 is 2 days late.", bill: Id.rent, from: "demo-doc-lease"))
        }
        if !world.day.settled.contains(Id.ada), isWaiting("demo-email", &world) {
            lines.append(line(
                "needs-you", "Ada asks for the slides before Thursday.", bill: Id.ada, from: "demo-mail-workshop",
                isReply: true))
        }
        if !world.day.settled.contains(Id.room) {
            lines.append(line("due", "Confirm the room today. It holds 24.", bill: Id.room, from: "demo-doc-room"))
        }
        if !world.day.settled.contains(Id.lease) {
            lines.append(line(
                "due", "The marina needs the signed lease tomorrow.", bill: Id.lease, from: "demo-doc-lease"))
        }
        lines.append([
            "kind": "deferred", "text": "Check the rent in the slip 22 lease.",
            "ledger": ["type": "extraction", "id": .string(String(Id.extraction))],
        ])
        let window: [String: JSONValue] = [
            "windowStart": demoStamp(world.at(7, 0, day: -1)), "windowEnd": demoStamp(made),
        ]
        let coverage: [String: JSONValue] = [
            "messagesRead": 14, "messagesTotal": 14, "documentsRead": 3, "documentsTotal": 3, "skipped": 0,
        ]
        return .object(window.merging([
            "id": "demo-brief", "date": .string(day(0, world)), "generatedAt": demoStamp(made), "lines": .array(lines),
            "coverage": .object(window.merging(coverage) { first, _ in first }),
            "coverageLine": "Read all 14 messages and 3 documents since yesterday.",
        ]) { first, _ in first })
    }

    private static func line(
        _ kind: String, _ text: String, bill: Int, from document: String, isReply: Bool = false
    ) -> JSONValue {
        var fields: [String: JSONValue] = [
            "kind": .string(kind), "text": .string(text),
            "ledger": ["type": "obligation", "id": .string(String(bill))],
            "source": ["documentId": .string(document), "span": ["start": 0, "end": 1]],
        ]
        if isReply { fields["reply"] = true }
        return .object(fields)
    }

    private static func confirmCard(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply {
        guard request.body["extractionId"]?.number == Double(Id.extraction), isWaiting("demo-confirm", &world) else {
            return .refuse(404, "not_found")
        }
        return .ok([
            "intentId": "demo-confirm", "field": "amount", "created": false,
            "queueHref": "/?open=waiting&intent=demo-confirm",
        ])
    }

    // MARK: Replies

    private static func mail(_ world: inout DemoWorld) -> JSONValue {
        var replies: [JSONValue] = []
        // The answer to Ada is the email that waits. Once that is decided she waits no longer.
        if !world.day.settled.contains(Id.ada), isWaiting("demo-email", &world) {
            replies.append(reply(
                Id.ada, "mail", name: "Ada Moreau", address: "ada@example.com", about: "Thursday workshop",
                document: "demo-mail-workshop", sent: world.at(16, 20, day: -1), deadline: day(1, world),
                live: ["intentId": "demo-email", "kind": "email.send", "tier": "approval", "state": "pending"]))
        }
        if !world.day.settled.contains(Id.kai) {
            replies.append(reply(
                Id.kai, "text", name: "Kai Mercer", address: "kai@example.org", about: "Dinner on Sunday at 7?",
                document: "demo-text-dinner", sent: world.at(19, 5, day: -1), drafts: 2, copyOnly: "group"))
        }
        if !world.day.settled.contains(Id.marina) {
            let saved: JSONValue = [
                "intentId": .string(Id.draft), "kind": "email.draft", "tier": "auto", "state": "executed",
            ]
            replies.append(reply(
                Id.marina, "mail", name: "Harbor Marina", address: "office@harbormarina.example.com",
                about: "Your slip next season", document: "demo-mail-marina", sent: world.at(9, 40, day: -3),
                live: world.day.isDrafted ? saved : .null))
        }
        return [
            "accounts": [], "hasTexts": true, "hasAttachments": true, "since": .string(day(-30, world)),
            "truncated": false, "needsReply": .array(replies), "people": [], "deadlines": [], "others": [],
            "totals": ["messages": 0, "senders": 0], "notImportant": [],
        ]
    }

    private static func reply(
        _ id: Int, _ kind: String, name: String, address: String, about: String, document: String, sent: Date,
        deadline: String? = nil, drafts: Int = 0, copyOnly: String? = nil, live: JSONValue = .null
    ) -> JSONValue {
        let row: JSONValue = [
            "kind": .string(kind), "documentId": .string(document),
            "sender": ["name": .string(name), "address": .string(address)], "subject": .string(about),
            "date": demoStamp(sent), "account": .null, "messages": 2, "unread": .null, "attachment": false,
        ]
        return [
            "row": row, "obligationId": number(id), "obligationIds": [number(id)],
            "deadline": text(deadline),
            "preparation": drafts > 0 ? "ready" : "failed", "outOfDate": false, "drafts": number(drafts),
            "copyOnly": text(copyOnly), "live": live,
        ]
    }

    private static func prepared(_ request: DemoRequest) -> JSONValue {
        guard request.query["ids"] == String(Id.kai) else { return ["replies": []] }
        let preparation: JSONValue = [
            "preparedAt": demoStamp(Date()), "outOfDate": false, "to": .null, "subject": .null, "copyOnly": "group",
            "summary": ["Kai plans dinner on Sunday and asks who comes."],
            "ask": ["text": "Can you make it at 7?", "documentId": "demo-text-dinner"], "deadline": .null,
            "options": [
                ["outcome": "Say yes", "body": "Count me in. Sunday at 7 works.", "gaps": []],
                [
                    "outcome": "Ask for a later time", "body": "I can be there at [[time]]. Does that still work?",
                    "gaps": ["time"],
                ],
            ],
            "related": [], "injectionSuspected": false,
        ]
        return ["replies": [[
            "obligationId": number(Id.kai), "state": "ready", "failure": .null, "preparation": preparation,
        ]]]
    }

    /// The model writes a draft to the marina. It is saved in the mail and sent to no one.
    private static func draft(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply {
        guard request.body["obligationId"]?.number == Double(Id.marina), request.body["body"] == nil else {
            return .refuse(502, "no_draft")
        }
        let isNew = !world.day.isDrafted
        if !world.day.isDrafted {
            world.activity.approved(Id.draft, "Saved an email draft in Gmail", at: Date())
        }
        world.day.isDrafted = true
        return .ok([
            "intentId": .string(Id.draft), "tier": "auto", "state": "executed", "kind": "email.draft",
            "activityHref": .string("/?open=done&intent=\(Id.draft)"), "created": .bool(isNew),
        ])
    }

    // MARK: Parts

    /// Whether the demo's queue still holds a proposal, asked the way the app asks.
    private static func isWaiting(_ intent: String, _ world: inout DemoWorld) -> Bool {
        guard let url = DemoServer.origin.url("/api/gate/approvals"),
              let reply = DemoApprovals.answer(DemoRequest(URLRequest(url: url)), &world),
              let list = try? JSONDecoder().decode(JSONValue.self, from: reply.body)
        else { return false }
        return list["intents"]?.items?.contains { $0["id"]?.string == intent } ?? false
    }

    private static func number(_ value: Int) -> JSONValue { .number(Double(value)) }

    private static func text(_ value: String?) -> JSONValue {
        guard let value else { return .null }
        return .string(value)
    }

    /// The calendar day `offset` days from the demo's today, as core writes one.
    private static func day(_ offset: Int, _ world: DemoWorld) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let parts = calendar.dateComponents([.year, .month, .day], from: world.at(12, day: offset))
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }
}
