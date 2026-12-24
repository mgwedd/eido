import Foundation

/// The demo's documents, mail, money and past chats. Everyone and everything in them is invented.
enum DemoLibrary {
    struct State {
        struct Document {
            let id: String
            let name: String
            let source: String
            let mime: String
            let type: String?
            let at: Date
            let text: String
            /// What core read from it: the field, the words, a value, and whether it is sure.
            var facts: [(field: String, raw: String, value: JSONValue, isSure: Bool)] = []
            var linked: [String] = []
        }

        struct Mail {
            let sender: (name: String, address: String)
            var cc: [(name: String, address: String)] = []
            var attachments: [String] = []
            var signals: [JSONValue] = []
        }

        struct Transaction {
            let id: String
            let at: Date
            let description: String
            let cents: Int
            let account: String
        }

        struct Chat {
            let id: String
            let title: String
            let at: Date
            let turns: [(isOwner: Bool, text: String)]
        }

        let documents: [Document]
        let mail: [String: Mail]
        let transactions: [Transaction]
        let chats: [Chat]

        init(now: Date) {
            func ago(_ days: Double) -> Date { now.addingTimeInterval(-days * 86_400) }
            documents = Self.documents(ago)
            mail = [
                "demo-mail-workshop": Mail(
                    sender: ("Ada Moreau", "ada@example.com"), cc: [("Kai Mercer", "kai@example.org")],
                    attachments: ["demo-doc-room"]),
                "demo-mail-marina": Mail(
                    sender: ("Harbor Marina", "office@harbormarina.example.com"), attachments: ["demo-doc-lease"]),
                "demo-mail-prize": Mail(
                    sender: ("Harbor Marina", "office@harbor-marina.example.org"),
                    signals: [
                        ["kind": "dmarc_fail"],
                        ["kind": "lookalike_domain", "detail": "harbor-marina.example.org looks like harbormarina.example.com"],
                    ]),
            ]
            transactions = Self.transactions(ago)
            chats = [
                Chat(id: "demo-chat-slip", title: "What the slip costs a year", at: ago(2), turns: [
                    (true, "What does slip 22 cost me in a year?"),
                    (false, "$4,953.60: the lease asks for $412.80 a month, and it runs for 12 months."),
                    (true, "And when can I give notice?"),
                    (false, "At any time, 30 days ahead. The lease says it has to be in writing."),
                ]),
                Chat(id: "demo-chat-cover", title: "Winter cover sizes", at: ago(6), turns: [
                    (true, "Which cover size did Kai suggest?"),
                    (false, "Kai wrote that a 24 foot cover fits, with a little room at the stern."),
                ]),
                Chat(id: "demo-chat-room", title: "Room for the workshop", at: ago(11), turns: [
                    (true, "How many people fit in the workshop room?"),
                    (false, "The booking says 24."),
                ]),
            ]
        }

        private static func documents(_ ago: (Double) -> Date) -> [Document] {
            [
                Document(
                    id: "demo-mail-workshop", name: "Thursday workshop", source: "gmail", mime: "message/rfc822",
                    type: nil, at: ago(1), text: """
                        Hi Sam,

                        The workshop is on Thursday at 10 AM. Could you send me the slides by Wednesday evening? \
                        The room booking is attached.

                        Ada
                        """, linked: ["demo-doc-room"]),
                Document(
                    id: "demo-text-dinner", name: "Sunday dinner", source: "messages", mime: "text/plain",
                    type: nil, at: ago(1), text: """
                        Kai: Dinner at ours on Sunday, bring the good olives.
                        Ada: I'm in.
                        Kai: Sam? Can you make it at 7?
                        """, linked: []),
                Document(
                    id: "demo-mail-marina", name: "Your slip next season", source: "gmail", mime: "message/rfc822",
                    type: nil, at: ago(3), text: """
                        Hello Sam,

                        Slip 22 is yours again next season at $412.80 a month. The lease is attached.

                        Harbor Marina
                        """, linked: ["demo-doc-lease"]),
                Document(
                    id: "demo-mail-prize", name: "Slip fee refund, act now", source: "gmail", mime: "message/rfc822",
                    type: nil, at: ago(4), text: """
                        Dear customer,

                        You are owed a refund on your slip. Answer today with your bank details to receive it.
                        """),
                Document(
                    id: "demo-doc-room", name: "Room booking.pdf", source: "gmail", mime: "application/pdf",
                    type: "Letter", at: ago(1), text: """
                        ROOM BOOKING
                        Room: North hall, first floor
                        Holds: 24 people
                        From 9 AM to 1 PM
                        Booked by Ada Moreau
                        """, linked: ["demo-mail-workshop"]),
                Document(
                    id: "demo-doc-insurance", name: "Boat insurance.pdf", source: "google-drive",
                    mime: "application/pdf", type: "Insurance policy", at: ago(19), text: """
                        GALE MUTUAL
                        Policy for one sailboat, hull and liability
                        Premium: $96.00 a month
                        The policy ends on June 30.
                        """,
                    facts: [
                        ("party", "GALE MUTUAL", .null, true),
                        ("amount", "$96.00", ["amount_minor": 9600, "currency": "USD"], true),
                    ]),
                Document(
                    id: "demo-doc-lease", name: "Slip 22 lease.pdf", source: "gmail", mime: "application/pdf",
                    type: "Contract", at: ago(3), text: """
                        SLIP LEASE
                        Harbor Marina rents slip 22 to Sam.
                        Rent: $412.80 a month, for 12 months
                        Either side may end this lease in writing, 30 days ahead.
                        """,
                    facts: [
                        ("party", "Harbor Marina", .null, true),
                        ("amount", "$412.80", ["amount_minor": 41280, "currency": "USD"], true),
                        ("action", "end this lease in writing, 30 days ahead", .null, false),
                    ], linked: ["demo-mail-marina"]),
            ]
        }

        /// Half a year of them, enough for a second page.
        private static func transactions(_ ago: (Double) -> Date) -> [Transaction] {
            var rows: [Transaction] = []
            for week in 0..<26 {
                let start = Double(week * 7)
                rows.append(Transaction(
                    id: "demo-txn-coffee-\(week)", at: ago(start + 1), description: "Pier Coffee",
                    cents: -(450 + week % 4 * 75), account: "demo-checking"))
                rows.append(Transaction(
                    id: "demo-txn-food-\(week)", at: ago(start + 3), description: "Corner Grocery",
                    cents: -(5210 + week % 5 * 634), account: "demo-checking"))
                if week % 2 == 0 {
                    rows.append(Transaction(
                        id: "demo-txn-pay-\(week)", at: ago(start + 4), description: "Northwind Studio pay",
                        cents: 290_000, account: "demo-checking"))
                }
                if week % 4 == 0 {
                    rows.append(Transaction(
                        id: "demo-txn-slip-\(week)", at: ago(start + 5), description: "Harbor Marina",
                        cents: -41_280, account: "demo-checking"))
                    rows.append(Transaction(
                        id: "demo-txn-boat-\(week)", at: ago(start + 5.5), description: "Gale Mutual",
                        cents: -9_600, account: "demo-checking"))
                    rows.append(Transaction(
                        id: "demo-txn-save-\(week)", at: ago(start + 6), description: "Interest",
                        cents: 1_312, account: "demo-savings"))
                }
            }
            return rows.sorted { $0.at > $1.at }
        }
    }

    static func answer(_ request: DemoRequest, _ world: inout DemoWorld) -> DemoReply? {
        let state = world.library
        if request.matches("GET", "/api/core/documents") { return list(request, state) }
        if request.matches("GET", "/api/core/documents/*") { return view(request.path[3], state) }
        if request.matches("GET", "/api/core/mail/thread") { return thread(request.query["doc"] ?? "", state) }
        if request.matches("GET", "/api/core/mail/*/signals") {
            guard let mail = state.mail[request.path[3]] else { return .refuse(404, "not_found") }
            return .ok(["signals": .array(mail.signals)])
        }
        if request.matches("GET", "/api/core/transactions") { return transactions(request, state) }
        if request.matches("GET", "/api/core/connectors/simplefin/accounts") { return accounts(world.now) }
        if request.matches("GET", "/api/core/conversations") {
            return page(request, state.chats, name: "conversations", summary)
        }
        if request.matches("GET", "/api/core/conversations/search") { return search(request.query["q"] ?? "", state) }
        if request.matches("GET", "/api/core/conversations/*") { return conversation(request.path[3], state) }
        return nil
    }

    /// One page of `items`, cut and told as core does.
    private static func page<Item>(
        _ request: DemoRequest, _ items: [Item], name: String, more: [String: JSONValue] = [:],
        _ told: (Item) -> JSONValue
    ) -> DemoReply {
        let limit = request.query["limit"].flatMap { Int($0) } ?? 50
        let offset = request.query["offset"].flatMap { Int($0) } ?? 0
        let rows = items.dropFirst(offset).prefix(limit).map(told)
        let next = offset + limit
        var body = more
        body[name] = .array(rows)
        body["nextOffset"] = next < items.count ? .number(Double(next)) : .null
        return .ok(.object(body))
    }

    // MARK: Documents

    private static func summary(_ document: State.Document) -> JSONValue {
        [
            "sha256": .string(document.id), "name": .string(document.name), "source": .string(document.source),
            "sourceRef": .string(document.id), "mime": .string(document.mime),
            "type": document.type.map(JSONValue.string) ?? .null, "typeSource": document.type == nil ? .null : "model",
            "entity": ["id": "demo-sam", "kind": "personal", "name": "Sam", "tag": "personal"],
            "ingestedAt": demoStamp(document.at), "occurredAt": demoStamp(document.at), "keyFacts": [],
        ]
    }

    private static func list(_ request: DemoRequest, _ state: State) -> DemoReply {
        let words = (request.query["q"] ?? "").lowercased().split(separator: " ")
        let found = state.documents.filter { document in
            let text = "\(document.name) \(document.text)".lowercased()
            return words.allSatisfy { text.contains($0) }
        }
        return page(request, found.sorted { $0.at > $1.at }, name: "documents", summary)
    }

    private static func view(_ id: String, _ state: State) -> DemoReply {
        guard let document = state.documents.first(where: { $0.id == id }) else { return .refuse(404, "not_found") }
        var lines: [JSONValue] = []
        var start = 0
        for (index, line) in document.text.components(separatedBy: "\n").enumerated() {
            lines.append(["n": .number(Double(index + 1)), "start": .number(Double(start)), "text": .string(line)])
            start += line.utf16.count + 1
        }
        let fields = document.facts.map { fact -> JSONValue in
            let place = (document.text as NSString).range(of: fact.raw)
            return [
                "field": .string(fact.field), "raw": .string(fact.raw), "value": fact.value,
                "span": ["start": .number(Double(place.location)), "end": .number(Double(place.location + place.length))],
                "line": .null, "confidence": .number(fact.isSure ? 0.97 : 0.5), "verified": .bool(fact.isSure),
            ]
        }
        let extraction: JSONValue = [
            "id": 1, "createdAt": demoStamp(document.at), "confirmedAt": .null, "fields": .array(fields),
        ]
        let linked = state.documents.filter { document.linked.contains($0.id) }.map { other -> JSONValue in
            ["sha256": .string(other.id), "name": .string(other.name), "source": .string(other.source)]
        }
        return .ok([
            "document": summary(document), "lines": .array(lines), "highlight": .null,
            "extractions": fields.isEmpty ? [] : [extraction],
            "linked": ["obligations": [], "documents": .array(linked)],
        ])
    }

    private static func thread(_ id: String, _ state: State) -> DemoReply {
        guard let mail = state.mail[id], let document = state.documents.first(where: { $0.id == id })
        else { return .refuse(404, "not_found") }
        let files = mail.attachments.compactMap { file -> JSONValue? in
            guard let name = state.documents.first(where: { $0.id == file })?.name else { return nil }
            return ["documentId": .string(file), "name": .string(name), "mime": "application/pdf"]
        }
        let message: JSONValue = [
            "documentId": .string(id), "fromOwner": false, "sender": party(mail.sender),
            "to": [party(("Sam", "sam@example.com"))], "cc": .array(mail.cc.map(party)), "date": demoStamp(document.at),
            "text": .string(document.text), "textCut": false, "unread": false, "attachments": .array(files),
            "signals": .array(mail.signals),
        ]
        return .ok([
            "kind": "mail", "subject": .string(document.name), "account": "sam@example.com", "total": 1,
            "messages": [message],
        ])
    }

    private static func party(_ party: (name: String, address: String)) -> JSONValue {
        ["name": .string(party.name), "address": .string(party.address)]
    }

    // MARK: Money

    private static let accountNames = [(id: "demo-checking", name: "Checking"), (id: "demo-savings", name: "Savings")]

    private static func named(_ id: String) -> JSONValue {
        ["id": .string(id), "name": .string(accountNames.first { $0.id == id }?.name ?? id)]
    }

    private static func transactions(_ request: DemoRequest, _ state: State) -> DemoReply {
        let account = request.query["account"]
        let rows = state.transactions.filter { account == nil || $0.account == account }
        return page(request, rows, name: "transactions", more: ["accounts": .array(accountNames.map { named($0.id) })]) { row in
            [
                "id": .string(row.id), "postedAt": demoStamp(row.at), "description": .string(row.description),
                "amountCents": .number(Double(row.cents)), "currency": "USD", "account": named(row.account),
                "entity": ["id": "demo-sam", "name": "Sam", "tag": "personal"], "linkedObligation": .null,
            ]
        }
    }

    private static func accounts(_ now: Date) -> DemoReply {
        let balances = ["demo-checking": 612_455, "demo-savings": 1_840_000]
        let accounts = accountNames.map { account -> JSONValue in
            [
                "id": .string(account.id), "name": .string(account.name), "currency": "USD",
                "balanceCents": .number(Double(balances[account.id] ?? 0)), "balanceAt": demoStamp(now),
                "entityId": "demo-sam", "backfillPending": false,
            ]
        }
        return .ok(["accounts": .array(accounts)])
    }

    // MARK: Past chats

    private static func summary(_ chat: State.Chat) -> JSONValue {
        [
            "id": .string(chat.id), "createdAt": demoStamp(chat.at), "lastActivityAt": demoStamp(chat.at),
            "collectionId": .null, "title": .string(chat.title), "archived": false, "documentCount": .null,
        ]
    }

    private static func conversation(_ id: String, _ state: State) -> DemoReply {
        guard let chat = state.chats.first(where: { $0.id == id }) else { return .refuse(404, "not_found") }
        let turns = chat.turns.enumerated().map { index, turn -> JSONValue in
            [
                "id": .string("\(id)-\(index)"), "role": turn.isOwner ? "user" : "assistant", "text": .string(turn.text),
                "at": demoStamp(chat.at.addingTimeInterval(Double(index) * 20)), "sources": [], "digested": false,
            ]
        }
        return .ok(["id": .string(id), "conversationId": .string(id), "turns": .array(turns), "digest": .null])
    }

    /// The turns that hold every word, each match between the marks core puts around it.
    private static func search(_ query: String, _ state: State) -> DemoReply {
        let words = query.split(separator: " ").map(String.init)
        var hits: [JSONValue] = []
        for chat in state.chats {
            for (index, turn) in chat.turns.enumerated() {
                guard !words.isEmpty, words.allSatisfy({ turn.text.range(of: $0, options: .caseInsensitive) != nil })
                else { continue }
                var snippet = turn.text
                if let word = words.first, let place = snippet.range(of: word, options: .caseInsensitive) {
                    snippet.replaceSubrange(place, with: "\u{E000}\(snippet[place])\u{E001}")
                }
                hits.append([
                    "conversationId": .string(chat.id), "turnId": .string("\(chat.id)-\(index)"), "kind": "raw",
                    "snippet": .string(snippet), "score": 1,
                ])
            }
        }
        return .ok(["hits": .array(hits)])
    }
}
