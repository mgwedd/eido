import CryptoKit
import Foundation
import SQLite3

/// Makes the files of the demo's copy the way core makes those of a real one.
enum DemoPocketFile {
    /// One row of a part, in the columns of the format.
    struct Item {
        let ref: String
        var at: Date?
        var ends: Date?
        var title: String?
        var who: String?
        var body: String?
        var thread: String?
        var shown = "every"
        var source = "gmail"
        var facts: JSONValue = [:]
        /// Whom an answer to it goes to. Not a column.
        var address: String?
    }

    // MARK: - Sealing

    /// Packed, filled up to a step of 64 KB, and sealed.
    static func seal(_ data: Data, key: SymmetricKey, aad: Data) throws -> Data {
        let packed = try (data as NSData).compressed(using: .zlib) as Data
        var padded = withUnsafeBytes(of: UInt32(packed.count).bigEndian) { Data($0) } + packed
        padded.append(Data(count: (65_536 - padded.count % 65_536) % 65_536))
        guard let sealed = try AES.GCM.seal(padded, using: key, authenticating: aad).combined else { throw PocketError.unreadable }
        return sealed
    }

    /// A part as a SQLite file in memory.
    static func database(_ name: String, _ items: [Item]) throws -> Data {
        var opened: OpaquePointer?
        let result = sqlite3_open(":memory:", &opened)
        defer { sqlite3_close(opened) }
        guard result == SQLITE_OK, let db = opened else { throw PocketError.unreadable }
        for made in PocketDatabase.made { try run(made[2], [], on: db) }
        try run("INSERT INTO meta VALUES ('format', '1'), ('name', ?1)", [name], on: db)
        let area = String(name.prefix { $0 != "/" })
        for item in items {
            try run(
                """
                INSERT INTO items (area, source, ref, at, ends, title, who, body, thread, shown, facts)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                """,
                [
                    area, item.source, item.ref, item.at.map(stamp), item.ends.map(stamp), item.title, item.who,
                    item.body, item.thread, item.shown, DemoApprovals.canonical(item.facts),
                ], on: db)
        }
        try run("INSERT INTO items_fts(items_fts) VALUES ('rebuild')", [], on: db)
        var size: Int64 = 0
        guard let bytes = sqlite3_serialize(db, "main", &size, 0) else { throw PocketError.unreadable }
        defer { sqlite3_free(bytes) }
        return Data(bytes: bytes, count: Int(size))
    }

    private static func run(_ sql: String, _ values: [String?], on db: OpaquePointer) throws {
        var prepared: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &prepared, nil) == SQLITE_OK, let statement = prepared
        else { throw PocketError.unreadable }
        defer { sqlite3_finalize(statement) }
        // SQLITE_TRANSIENT: SQLite takes a copy before the call returns.
        let copies = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (index, value) in values.enumerated() {
            let place = Int32(index + 1)
            let bound = value.map { sqlite3_bind_text(statement, place, $0, -1, copies) } ?? sqlite3_bind_null(statement, place)
            guard bound == SQLITE_OK else { throw PocketError.unreadable }
        }
        guard sqlite3_step(statement) == SQLITE_DONE else { throw PocketError.unreadable }
    }

    private static func stamp(_ date: Date) -> String { demoStamp(date).string ?? "" }

    // MARK: - What is in it

    /// Every item by the name of its part: its area and its month in UTC.
    static func content(_ world: DemoWorld) -> [String: [Item]] {
        let areas = [
            "email": mail(world), "texts": texts(world), "calendar": calendar(world), "todos": todos(world),
            "money": money(world), "docs": documents(world),
        ]
        var parts: [String: [Item]] = [:]
        for (area, items) in areas {
            for item in items {
                let month = item.at.map { String(stamp($0).prefix(7)) } ?? "undated"
                parts["\(area)/\(month)", default: []].append(item)
            }
        }
        return parts
    }

    private static let sam = "sam@example.com"

    private static func mail(_ world: DemoWorld) -> [Item] {
        func ago(_ days: Double) -> Date { world.now.addingTimeInterval(-days * 86_400) }
        func letter(
            _ ref: String, _ days: Double, _ who: String, _ address: String, _ title: String, _ body: String?,
            thread: String, isMine: Bool = false, files: [String] = [], shown: String = "every"
        ) -> Item {
            var facts: [String: JSONValue] = [
                "from": .string(isMine ? "Sam <\(sam)>" : "\(who) <\(address)>"),
                "to": [.string(isMine ? address : sam)], "cc": [], "mailbox": .string(sam), "fromMe": .bool(isMine),
            ]
            if shown == "every" { facts["attachments"] = .array(files.map(JSONValue.string)) }
            return Item(
                ref: ref, at: ago(days), title: title, who: isMine ? "Sam" : who, body: body, thread: thread, shown: shown,
                facts: .object(facts), address: address)
        }
        let ada = "ada@example.com", marina = "office@harbormarina.example.com", kai = "kai@example.org"
        return [
            letter(
                "demo-mail-workshop", 1, "Ada Moreau", ada, "Thursday workshop",
                "Hi Sam,\n\nThe workshop is on Thursday at 10 AM. Could you send me the slides by Wednesday evening? The room booking is attached.\n\nAda",
                thread: "workshop", files: ["Room booking.pdf"]),
            letter(
                "demo-mail-workshop-2", 2.2, "Ada Moreau", ada, "Re: Thursday workshop",
                "Yes, 24 seats. The north hall is fine.\n\nSam", thread: "workshop", isMine: true),
            letter(
                "demo-mail-workshop-1", 2.4, "Ada Moreau", ada, "Thursday workshop",
                "Hi Sam,\n\nAre you still on for Thursday? I would like to book the north hall. Does it have to hold more than 20?\n\nAda",
                thread: "workshop"),
            letter(
                "demo-mail-marina", 3, "Harbor Marina", marina, "Your slip next season",
                "Hello Sam,\n\nSlip 22 is yours again next season at $412.80 a month. The lease is attached.\n\nHarbor Marina",
                thread: "slip", files: ["Slip 22 lease.pdf"]),
            letter(
                "demo-mail-clinic", 5, "Elm Street Clinic", "desk@elmclinic.example.com", "Your appointment", nil,
                thread: "clinic", shown: "about"),
            letter(
                "demo-mail-cover", 8, "Kai Mercer", kai, "Winter cover",
                "A 24 foot cover fits, with a little room at the stern. Mine lasted six winters.\n\nKai", thread: "cover"),
            letter(
                "demo-mail-yard", 34, "Cove Boatyard", "hello@coveboatyard.example.com", "Winter storage, last places",
                "We have four places left in the shed. Haul-out is on weekdays until the first frost.", thread: "yard"),
            letter(
                "demo-mail-policy", 63, "Gale Mutual", "service@galemutual.example.com", "Your policy",
                "Your policy for one sailboat runs to June 30. The premium is $96.00 a month.", thread: "policy",
                files: ["Boat insurance.pdf"]),
        ]
    }

    /// A day of one conversation each, a line for each text, with the times in UTC.
    private static func texts(_ world: DemoWorld) -> [Item] {
        func day(_ ref: String, _ days: Double, _ who: String, thread: String, _ lines: [(who: String, text: String)]) -> Item {
            let last = world.now.addingTimeInterval(-days * 86_400)
            // One time for all of them, so that they are on one day in UTC whatever the hour is now.
            let time = stamp(last).dropFirst(11).prefix(5)
            let body = lines.map { "\(time) \($0.who): \($0.text)" }.joined(separator: "\n")
            return Item(
                ref: ref, at: last, who: who, body: body, thread: thread, source: "messages",
                facts: ["chat": .string(thread), "service": "iMessage", "fromMe": .bool(lines.last?.who == "Me")])
        }
        return [
            day("demo-texts-kai-1", 1, "Kai Mercer", thread: "kai", [
                ("Kai Mercer", "Dinner at ours on Sunday, bring the good olives."),
                ("Me", "The green ones?"), ("Kai Mercer", "The green ones. Can you make it at 7?"),
            ]),
            day("demo-texts-kai-2", 4, "Kai Mercer", thread: "kai", [
                ("Me", "Did you take the cover off yet?"), ("Kai Mercer", "Next week, if it stays dry."),
            ]),
            day("demo-texts-rosa", 6, "Rosa Lind", thread: "rosa", [
                ("Rosa Lind", "I left your charts at the harbor office."), ("Me", "Thank you! I'll get them tomorrow."),
            ]),
            day("demo-texts-kai-3", 38, "Kai Mercer", thread: "kai", [
                ("Kai Mercer", "The yard has four places left, if you want one."),
            ]),
        ]
    }

    /// The same days that the demo's own day shows.
    private static func calendar(_ world: DemoWorld) -> [Item] {
        (0...14).flatMap { offset -> [Item] in
            let day = world.at(0, day: offset)
            let parts = Calendar.current.dateComponents([.year, .month, .day], from: day)
            let name = String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
            return (DemoDay.events(name, world)["events"]?.items ?? []).compactMap { event in
                guard let id = event["id"]?.string, let start = event["start"]?.string.flatMap(ISODate.parse),
                      let end = event["end"]?.string.flatMap(ISODate.parse)
                else { return nil }
                return Item(
                    ref: "\(id)-\(offset)", at: start, ends: end, title: event["title"]?.string, source: "apple-eventkit",
                    facts: ["allDay": event["allDay"] ?? false, "calendar": "Home"])
            }
        }
    }

    private static func todos(_ world: DemoWorld) -> [Item] {
        func todo(_ ref: String, _ days: Double, _ title: String, due: Int? = nil, notes: String? = nil, isDone: Bool = false) -> Item {
            var facts: [String: JSONValue] = ["status": isDone ? "completed" : "open"]
            if let due {
                let parts = Calendar.current.dateComponents([.year, .month, .day], from: world.at(12, day: due))
                facts["due"] = .string(String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0))
            }
            return Item(
                ref: ref, at: world.now.addingTimeInterval(-days * 86_400), title: title, body: notes, source: "things",
                facts: .object(facts))
        }
        return [
            todo("demo-things-winter", 9, "Order the winter cover", notes: "24 foot, says Kai"),
            todo("demo-things-lease", 3, "Sign the lease for slip 22", due: 1),
            todo("demo-things-olives", 1, "Buy green olives", due: 0),
            todo("demo-things-charts", 6, "Get the charts from the harbor office", isDone: true),
        ]
    }

    private static func money(_ world: DemoWorld) -> [Item] {
        let accounts = ["demo-checking": "Checking", "demo-savings": "Savings"]
        return world.library.transactions.map { payment in
            Item(
                ref: payment.id, at: payment.at, title: nil, who: payment.description, source: "simplefin",
                facts: [
                    "amountCents": .number(Double(payment.cents)), "currency": "USD",
                    "account": .string(accounts[payment.account] ?? payment.account),
                ])
        }
    }

    private static func documents(_ world: DemoWorld) -> [Item] {
        world.library.documents.filter { $0.mime == "application/pdf" }.map { document in
            var facts: [String: JSONValue] = ["mime": .string(document.mime)]
            facts["type"] = document.type.map(JSONValue.string)
            return Item(
                ref: document.id, at: document.at, title: document.name, body: document.text, source: document.source,
                facts: .object(facts))
        }
    }
}
