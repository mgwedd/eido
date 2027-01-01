import CryptoKit
import Foundation
import Testing

@testable import Eido

enum ApprovalFixture {
    static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// A checked approval of `payload`, as the gate would have prepared it.
    static func checked(
        _ kind: String, _ payload: String, id: String = "intent-1", nonce: String = "nonce-1", injection: InjectionFlag? = nil
    ) throws -> CheckedApproval {
        try CheckedApproval(PreparedApproval(
            intentId: id, kind: kind, party: "eido", origin: "task", payload: payload, payloadHash: hash(payload), nonce: nonce,
            documentIds: [], editedFrom: nil, rationale: nil, rationaleFrom: nil, injection: injection))
    }

    /// New York in winter, five hours behind UTC, on a Wednesday.
    static let clock = ApprovalClock(
        now: Date(timeIntervalSince1970: 1_799_254_800), // 2027-01-06T17:00:00Z
        timeZone: TimeZone(identifier: "America/New_York") ?? .gmt, locale: Locale(identifier: "en_US"))

    static func content(_ kind: String, args: String, beside: String = "") throws -> ApprovalContent? {
        let approval = try checked(kind, #"{"args":\#(args),"kind":"\#(kind)"\#(beside)}"#)
        return ApprovalContent(approval, clock: clock)
    }

    /// Every text the approval's screen draws from `content`, with plain spaces.
    static func shown(_ content: ApprovalContent) -> [String] {
        var texts = [content.headline, content.aside, content.reach, content.move?.from, content.move?.to].compactMap { $0 }
        if let message = content.message {
            texts += [message.sender, message.senderDetail, message.subject, message.text].compactMap { $0 }
            texts += message.people.flatMap { [$0.address, $0.detail] }
        }
        texts += (content.event?.guests ?? []).map(\.address)
        for field in content.fields { texts += [field.label, field.value] + [field.remark].compactMap { $0 } }
        return texts.map { $0.replacingOccurrences(of: "\u{202F}", with: " ") }
    }
}

struct ApprovalContentTests {
    static let sha = String(repeating: "ab", count: 32)

    struct Case: Sendable, CustomTestStringConvertible {
        let kind: String
        let args: String
        var beside = ""
        /// Words that must be on screen, each inside one of the texts.
        let seen: [String]
        var testDescription: String { kind }
    }

    /// One proposal of every kind the gate knows, with every field its schema has.
    static let cases: [Case] = [
        Case(kind: "email.send",
             args: #"{"bcc":["d@example.com"],"body":"Hello there","cc":["c@example.org"],"draftId":"draft-7","subject":"Slides","to":["a@example.com","b@example.com"]}"#,
             beside: #","connector":"gmail","from":"sam@example.com","recipientDomains":[{"domain":"example.com","kind":"business"},{"domain":"example.org","kind":"provider"}],"sensitivity":"sensitive""#,
             seen: ["a@example.com", "b@example.com", "c@example.org", "d@example.com", "Hello there", "Slides",
                    "draft-7", "Sending uses up this draft, so it leaves your drafts", "Gmail", "sam@example.com", "To, Business", "Cc, Personal", "Bcc, hidden from the others, Business",
                    "Sensitive"]),
        Case(kind: "email.send", args: #"{"body":"Hello","subject":"Slides","to":["a@example.com"]}"#,
             beside: #","replies":{"days":30,"hide":["amounts","people"],"see":45}"#,
             seen: ["Replies", "eido gets a short summary of the replies, for 30 days after it is sent, with amounts and names hidden."]),
        Case(kind: "email.sort",
             args: #"{"count":1201,"groups":[{"change":{"read":true,"to":"archive"},"count":1200,"name":"Newsletters"},{"change":{"folder":"Boat","label":"Later","read":false,"to":"folder"},"count":1,"name":"Dock"}],"listSha256":"\#(sha)"}"#,
             beside: #","connector":"gmail""#,
             seen: ["Newsletters", "1,200 emails \u{00B7} Archive, mark read", "Dock", "1 email \u{00B7} Move to \u{201C}Boat\u{201D}, label \u{201C}Later\u{201D}", "Gmail"]),
        Case(kind: "email.draft",
             args: #"{"body":"Words","inReplyToMessageId":"m-9","subject":"","to":["a@example.com"]}"#,
             seen: ["Words", "m-9", "No subject", "a@example.com", "It does not say from which account"]),
        Case(kind: "email.reply",
             args: #"{"body":"Yes","cc":["c@example.com"],"messageId":"m-1","messageSha256":"\#(sha)","replyAll":true,"to":["a@example.com"]}"#,
             beside: #","connector":"proton-mail""#,
             seen: ["Yes", "Reply to all", "m-1", "a@example.com", "c@example.com", "Proton Mail"]),
        Case(kind: "email.forward",
             args: #"{"messageId":"m-1","messageSha256":"\#(sha)","note":"See below","to":["a@example.com"]}"#,
             seen: ["See below", "m-1", "a@example.com"]),
        Case(kind: "email.label", args: #"{"add":["Work"],"messageIds":["m-1","m-2"],"remove":["Later"]}"#,
             beside: #","connector":"gmail""#, seen: ["Work", "Later", "m-1\nm-2", "Gmail"]),
        Case(kind: "email.archive", args: #"{"messageIds":["m-1"]}"#, seen: ["m-1"]),
        Case(kind: "email.markRead", args: #"{"messageIds":["m-1"],"read":false}"#, seen: ["m-1", "Mark as read", "No"]),
        Case(kind: "email.trash", args: #"{"messageIds":["m-1"]}"#, seen: ["m-1"]),
        Case(kind: "email.untrash",
             args: #"{"messageIds":["m-1"],"priorLabels":[{"labels":["INBOX","Work"],"messageId":"m-1"}],"sourceIntentId":"i-3"}"#,
             seen: ["INBOX, Work", "messageId: m-1", "i-3"]),
        Case(kind: "calendar.create",
             args: #"{"allDay":false,"category":"Boat","description":"Bring the keys","end":"2027-01-07T16:00:00Z","entity":"personal","guests":["g@example.com"],"location":"Dock C","start":"2027-01-07T15:00:00Z","title":"Walk-through"}"#,
             seen: ["Walk-through", "Boat", "Bring the keys", "personal", "g@example.com", "Dock C",
                    "Thu, Jan 7, 2027, 10:00 AM to 11:00 AM EST"]),
        Case(kind: "calendar.edit", args: #"{"eventUid":"uid-1","start":"2027-01-07T15:00:00Z","title":"New name"}"#,
             seen: ["uid-1", "Starts", "Thu, Jan 7, 2027, 10:00 AM EST", "New name", "Only what is listed here changes.",
                    "An email goes to everyone already on this event. eido can't show who."]),
        Case(kind: "calendar.delete", args: #"{"eventUid":"uid-1"}"#,
             seen: ["uid-1", "An email goes to everyone already on this event. eido can't show who."]),
        Case(kind: "reminder.create", args: #"{"due":"2027-01-07T15:00:00Z","list":"Home","notes":"Blue one","title":"Buy rope"}"#,
             seen: ["Buy rope", "Home", "Blue one", "Thu, Jan 7, 2027, 10:00 AM EST"]),
        Case(kind: "apple.event_create",
             args: #"{"allDay":true,"calendarId":"cal-1","end":"2027-01-10T00:00:00Z","location":"Cove","notes":"Pack","start":"2027-01-08T00:00:00Z","title":"Sail"}"#,
             seen: ["Sail", "cal-1", "Cove", "Pack", "Fri, Jan 8, 2027 to Sat, Jan 9, 2027, all day"]),
        Case(kind: "apple.event_update",
             args: #"{"allDay":false,"calendarId":"cal-1","end":"2027-01-07T16:00:00Z","id":"ev-1","modifiedAt":"2027-01-01T15:00:00Z","start":"2027-01-07T15:00:00Z","title":"Sail"}"#,
             seen: ["Sail", "ev-1", "cal-1", "Last changed", "Anything there now is removed"]),
        Case(kind: "apple.reminder_create", args: #"{"due":"2027-01-07T15:00:00Z","listId":"list-1","notes":"Soon","title":"Call"}"#,
             seen: ["Call", "list-1", "Soon", "10:00 AM"]),
        Case(kind: "apple.reminder_complete", args: #"{"id":"rem-1"}"#, seen: ["Reminder ID", "rem-1"]),
        Case(kind: "things.add_todo",
             args: #"{"area":"ar-1","checklist":["one","two"],"deadline":"2027-02-01","notes":"n1","project":"pr-1","tags":["Boat"],"text":"free text","title":"Order rope","when":"evening"}"#,
             seen: ["Order rope", "ar-1", "one\ntwo", "Mon, Feb 1, 2027", "n1", "pr-1", "Boat", "free text", "This evening"]),
        Case(kind: "things.update_todo", args: #"{"id":"td-1","list":"Someday list","title":"Better name","when":"2027-01-05"}"#,
             seen: ["td-1", "Someday list", "Better name", "Tue, Jan 5, 2027", "This date has passed"]),
        Case(kind: "things.schedule_todo", args: #"{"id":"td-1","when":"2027-01-06"}"#, seen: ["td-1", "Wed, Jan 6, 2027"]),
        Case(kind: "things.complete_todo", args: #"{"id":"td-1"}"#, seen: ["To-do ID", "td-1"]),
        Case(kind: "things.cancel_todo", args: #"{"id":"td-1"}"#, seen: ["td-1"]),
        Case(kind: "things.add_project", args: #"{"area":"Home","title":"Refit","when":""}"#, seen: ["Refit", "Home", "None"]),
        Case(kind: "file.create", args: #"{"content":"line one","path":"a/b.txt","root":"papers"}"#, seen: ["line one", "a/b.txt", "papers"]),
        Case(kind: "file.rename", args: #"{"newName":"lease.pdf","path":"scan.pdf","root":"papers"}"#, seen: ["lease.pdf", "scan.pdf", "papers"]),
        Case(kind: "file.move", args: #"{"path":"scan.pdf","root":"papers","toPath":"boat/scan.pdf"}"#, seen: ["scan.pdf", "boat/scan.pdf", "papers"]),
        Case(kind: "file.delete", args: #"{"path":"scan.pdf","root":"papers"}"#, seen: ["scan.pdf", "papers"]),
        Case(kind: "messages.send", args: #"{"conversation":"chat-1","name":"Kai","service":"iMessage","text":"On my way","to":"+15550100"}"#,
             seen: ["On my way", "Name in Contacts", "Kai", "+15550100", "iMessage", "chat-1"]),
        Case(kind: "kite.fly", args: #"{"height":40,"wind":{"from":"west","gusts":true}}"#,
             beside: #","colour":"red""#, seen: ["height", "40", "from: west; gusts: Yes", "colour", "red"]),
    ]

    @Test("every value of the payload is on screen, whatever the kind", arguments: ApprovalContentTests.cases)
    func nothingIsDropped(item: Case) throws {
        let content = try #require(try ApprovalFixture.content(item.kind, args: item.args, beside: item.beside))
        let shown = ApprovalFixture.shown(content)
        for words in item.seen {
            #expect(shown.contains { $0.contains(words) }, "\(words) is missing from \(shown)")
        }
    }

    @Test("new tags of a to-do say that they replace the ones it has, and those of a new to-do do not", arguments: [
        (#"["Boat"]"#, "Boat"), ("[]", "None"),
    ])
    func tagsReplace(tags: String, shown: String) throws {
        let change = try #require(try ApprovalFixture.content("things.update_todo", args: #"{"id":"td-1","tags":\#(tags)}"#))
        let field = try #require(change.fields.first { $0.id == "tags" })
        #expect(field.value == shown)
        #expect(field.remark == "This replaces all the tags the to-do has now")
        let new = try #require(try ApprovalFixture.content("things.add_todo", args: #"{"tags":\#(tags),"title":"Order rope"}"#))
        #expect(new.fields.first { $0.id == "tags" }?.value == shown)
        #expect(new.fields.allSatisfy { $0.remark == nil })
    }

    @Test("a field this app does not know is shown by its own name, for every kind", arguments: ApprovalContentTests.cases)
    func unknownField(item: Case) throws {
        let args = #"{"zebraRule":"stripes","# + String(item.args.dropFirst())
        let beside = item.beside + #","otherRule":["x","y"]"#
        let content = try #require(try ApprovalFixture.content(item.kind, args: args, beside: beside))
        #expect(content.fields.contains { $0.label == "zebraRule" && $0.value == "stripes" })
        #expect(content.fields.contains { $0.label == "otherRule" && $0.value == "x, y" })
    }

    @Test("only the hash of the message a reply or a forward is about is left out")
    func hiddenHash() throws {
        let args = #"{"messageId":"m-1","messageSha256":"\#(Self.sha)","to":["a@example.com"]}"#
        let forward = try #require(try ApprovalFixture.content("email.forward", args: args))
        #expect(!ApprovalFixture.shown(forward).contains { $0.contains(Self.sha) })
        #expect(forward.message?.original?.documentId == Self.sha)
        // Something else in its place is not a hash, so it is shown.
        let odd = args.replacingOccurrences(of: Self.sha, with: "not a hash")
        let other = try #require(try ApprovalFixture.content("email.forward", args: odd))
        #expect(ApprovalFixture.shown(other).contains("not a hash"))
        #expect(other.message?.original == nil)
    }

    @Test("a payload without a part its kind needs can't be approved", arguments: [
        ("email.send", #"{"body":"x","subject":"y"}"#),
        ("email.send", #"{"body":"x","subject":"y","to":"a@example.com"}"#),
        ("email.send", #"{"body":"x","subject":"y","to":["a@example.com",7]}"#),
        ("email.forward", #"{"messageId":"m-1","to":["a@example.com"]}"#),
        ("messages.send", #"{"conversation":"c","service":"SMS","to":"+15550100"}"#),
        ("file.delete", #"{"root":"papers"}"#),
        ("things.complete_todo", "{}"),
        ("email.sort", #"{"count":3,"groups":[{"change":{"read":true,"to":"archive"},"count":2,"name":"News"}],"listSha256":"x"}"#),
        ("email.sort", #"{"count":2,"groups":[{"change":{"read":true,"to":"trash"},"count":2,"name":"News"}],"listSha256":"x"}"#),
        ("calendar.create", #"{"allDay":"no","end":"2027-01-07T16:00:00Z","entity":"p","start":"2027-01-07T15:00:00Z","title":"t"}"#),
    ])
    func missingPart(kind: String, args: String) throws {
        #expect(try ApprovalFixture.content(kind, args: args) == nil)
    }

    @Test("a mail count beyond what a whole number holds is turned away, not a crash", arguments: [
        #"{"count":1e30,"groups":[],"listSha256":"x"}"#,
        #"{"count":1e30,"groups":[{"change":{"read":true,"to":"archive"},"count":1e30,"name":"News"}],"listSha256":"x"}"#,
    ])
    func hugeMailCount(args: String) throws {
        #expect(try ApprovalFixture.content("email.sort", args: args) == nil)
    }

    @Test("a number too large to write out exactly can't be approved")
    func hugeNumber() throws {
        #expect(try ApprovalFixture.content("kite.fly", args: #"{"height":9007199254740993}"#) == nil)
        #expect(try ApprovalFixture.content("kite.fly", args: #"{"height":9007199254740991}"#)?.fields.first?.value == "9007199254740991")
    }

    @Test("a domain that belongs to no recipient stays in view, and so does a list that can't be read", arguments: [
        #"[{"domain":"example.com","kind":"business"},{"domain":"elsewhere.example","kind":"business"}]"#,
        #"[{"domain":"example.com","kind":"cousin"}]"#,
    ])
    func domains(list: String) throws {
        let content = try #require(try ApprovalFixture.content(
            "email.send", args: #"{"body":"x","subject":"y","to":["a@example.com"]}"#,
            beside: #","recipientDomains":\#(list)"#))
        #expect(content.fields.contains { $0.label == "Domains" && $0.value.contains("domain: example.com") })
    }

    @Test("a recipient's domain is matched whole, so a look-alike gets no mark")
    func lookalike() throws {
        let content = try #require(try ApprovalFixture.content(
            "email.send", args: #"{"body":"x","subject":"y","to":["a@EXAMPLE.com","b@notexample.com"]}"#,
            beside: #","recipientDomains":[{"domain":"example.com","kind":"business"}]"#))
        #expect(content.message?.people.map(\.counted) == ["Business", nil])
    }

    @Test("characters that hide or reorder text are written out")
    func hiddenCharacters() throws {
        let content = try #require(try ApprovalFixture.content(
            "email.send", args: #"{"body":"pay\u200bme","subject":"y","to":["a\u202emoc@example.com"]}"#))
        #expect(content.message?.people.first?.address == "a[U+202E]moc@example.com")
        #expect(content.message?.text == "pay[U+200B]me")
        #expect(ApprovalText.visible("a\r\nb\tc 👩‍🚀") == "a\nb\tc 👩‍🚀")
    }

    @Test("a value that is one line can't be made to look like more", arguments: [
        ("email.send", #"{"body":"x","subject":"Hi\nTo: z@example.com","to":["a@example.com\n\tb"]}"#,
         ["Hi[U+000A]To: z@example.com", "a@example.com[U+000A][U+0009]b", "To a@example.com[U+000A][U+0009]b"]),
        ("file.delete", #"{"path":"a\nb.txt","root":"papers\u200b"}"#, ["a[U+000A]b.txt", "papers[U+200B]"]),
        ("things.add_todo", #"{"checklist":["one\ntwo","three"],"notes":"n1\nn2","title":"Rope\nDone"}"#,
         ["Rope[U+000A]Done", "one[U+000A]two\nthree", "n1\nn2"]),
        ("kite.fly", #"{"wind\nspeed":"a\nb"}"#, ["wind[U+000A]speed", "a[U+000A]b"]),
    ])
    func oneLine(kind: String, args: String, seen: [String]) throws {
        let content = try #require(try ApprovalFixture.content(kind, args: args))
        let shown = ApprovalFixture.shown(content)
        for words in seen { #expect(shown.contains(words), "\(words) is missing from \(shown)") }
    }

    /// A kind, its arguments, the line beside the buttons and what Face ID says.
    static let reaches: [(String, String, String?, String)] = [
        ("email.send", #"{"body":"x","subject":"y","to":["ada@example.com"]}"#,
         "To ada@example.com", "Send this email to ada@example.com"),
        ("email.send", #"{"bcc":["c@example.com"],"body":"x","cc":["b@example.com"],"subject":"y","to":["ada@example.com"]}"#,
         "To ada@example.com and 2 more, 1 hidden from the others", "Send this email to ada@example.com and 2 more"),
        ("email.reply", #"{"body":"x","messageId":"m","messageSha256":"s","replyAll":false,"to":["ada@example.com"]}"#,
         "To ada@example.com", "Send this reply to ada@example.com"),
        ("messages.send", #"{"conversation":"c","service":"SMS","text":"Hi","to":"+15550100"}"#,
         "To +15550100", "Send this message to +15550100"),
        ("calendar.create", #"{"allDay":true,"end":"2027-01-08T00:00:00Z","entity":"p","guests":["kai@example.org","b@example.com"],"start":"2027-01-07T00:00:00Z","title":"Fair"}"#,
         "Invites kai@example.org and 1 more", "Send this invitation to kai@example.org and 1 more"),
        ("calendar.edit", #"{"eventUid":"u","title":"New"}"#,
         "Emails everyone already on this event", "Change this event and email everyone already on it"),
        ("calendar.edit", #"{"eventUid":"u","guests":["kai@example.org"]}"#,
         "Invites kai@example.org", "Change this event and email kai@example.org"),
        ("calendar.edit", #"{"eventUid":"u","guests":[]}"#, nil, "Change this event"),
        ("calendar.delete", #"{"eventUid":"u"}"#,
         "Emails everyone already on this event", "Cancel this event and email everyone already on it"),
        ("email.send", #"{"body":"x","subject":"y","to":[]}"#, nil, "Send this email"),
        // A draft goes to nobody yet.
        ("email.draft", #"{"body":"x","subject":"y","to":["ada@example.com"]}"#, nil, "Save this draft"),
        ("things.add_todo", #"{"title":"Order rope"}"#, nil, "Add this to-do"),
    ]

    @Test("whom it reaches is said beside the buttons and by Face ID", arguments: ApprovalContentTests.reaches)
    func reach(kind: String, args: String, line: String?, face: String) throws {
        let content = try #require(try ApprovalFixture.content(kind, args: args))
        #expect(content.reach == line)
        #expect(content.faceReason == face)
    }

    @Test("a change that sets the guests says who gets the email", arguments: [
        (#"["kai@example.org"]"#, "The guests listed here replace the ones on this event, and an email goes to them."),
        ("[]", "This takes every guest off this event, and they get no email about it."),
    ])
    func changedGuests(guests: String, words: String) throws {
        let content = try #require(try ApprovalFixture.content("calendar.edit", args: #"{"eventUid":"u","guests":\#(guests)}"#))
        #expect(content.aside == "Only what is listed here changes. \(words)")
    }

    @Test("a change of times that does not say whether they are days is not drawn or read as timed")
    func timesOrDays() throws {
        let times = #""end":"2027-01-08T02:00:00Z","eventUid":"u","start":"2027-01-08T01:00:00Z""#
        let open = try #require(try ApprovalFixture.content("calendar.edit", args: "{\(times)}"))
        #expect(open.event == nil)
        #expect(!open.fields.contains { $0.id == "when" })
        let start = try #require(open.fields.first { $0.id == "start" })
        // The evening before in New York, and the day after if it lasts all day.
        #expect(start.value.replacingOccurrences(of: "\u{202F}", with: " ") == "Thu, Jan 7, 2027, 8:00 PM EST")
        #expect(start.remark == "If this event lasts all day, only the day counts: Fri, Jan 8, 2027")
        #expect(open.fields.contains { $0.id == "end" && $0.remark != nil })

        let timed = try #require(try ApprovalFixture.content("calendar.edit", args: #"{"allDay":false,\#(times)}"#))
        #expect(timed.event != nil)
        #expect(timed.fields.contains { $0.id == "when" })
    }

    @Test("the title names what one proposal does", arguments: [
        ("email.send", #"{"body":"x","subject":"y","to":["a@example.com","b@example.com"]}"#, "Email to a@example.com, b@example.com"),
        ("email.draft", #"{"body":"x","subject":"y","to":["a@example.com"]}"#, "Draft to a@example.com"),
        ("email.archive", #"{"messageIds":["1","2","3"]}"#, "Archive 3 messages"),
        ("email.markRead", #"{"messageIds":["1"],"read":false}"#, "Mark 1 message unread"),
        ("calendar.create", #"{"allDay":false,"end":"2027-01-07T16:00:00Z","entity":"p","start":"2027-01-07T15:00:00Z","title":"Lunch"}"#, "Create event: Lunch"),
        ("messages.send", #"{"conversation":"c","service":"SMS","text":"Hi","to":"+15550100"}"#, "Text to +15550100"),
        ("things.complete_todo", #"{"id":"td-1"}"#, "Complete a to-do"),
        ("things.add_todo", #"{"title":"Order rope"}"#, "Order rope"),
    ])
    func titles(kind: String, args: String, title: String) throws {
        #expect(try ApprovalFixture.content(kind, args: args)?.title == title)
    }

    @Test("an email to nobody says so instead of drawing a path")
    func nobody() throws {
        let content = try #require(try ApprovalFixture.content("email.send", args: #"{"body":"x","subject":"y","to":[]}"#))
        #expect(content.message?.people.isEmpty == true)
    }

    @Test("an event that can't be drawn still names its guests")
    func undrawnGuests() throws {
        let content = try #require(try ApprovalFixture.content(
            "calendar.create",
            args: #"{"allDay":true,"end":"2027-01-08T00:00:00Z","entity":"p","guests":["g@example.com","h@example.com"],"start":"2027-01-07T00:00:00Z","title":"Fair"}"#))
        #expect(content.event == nil)
        #expect(content.fields.contains { $0.label == "Guests" && $0.value == "g@example.com, h@example.com" })
    }
}

struct ApprovalTextTests {
    @Test("what a screen would not show is written out", arguments: [
        ("a\u{FE0F}b", "a[U+FE0F]b"), ("a\u{200D}b", "a[U+200D]b"), ("a\u{200C}b", "a[U+200C]b"),
        ("a\u{200E}b", "a[U+200E]b"), ("a\u{200F}b", "a[U+200F]b"), ("a\u{061C}b", "a[U+061C]b"),
        ("a\u{3164}b", "a[U+3164]b"), ("a\u{1160}b", "a[U+1160]b"), ("a\u{034F}b", "a[U+034F]b"),
        ("a\u{180B}b", "a[U+180B]b"), ("a\u{180F}b", "a[U+180F]b"), ("a\u{2800}b", "a[U+2800]b"),
        ("a\u{E000}b", "a[U+E000]b"), ("a\u{E0041}b", "a[U+E0041]b"), ("a\u{AD}b", "a[U+00AD]b"),
        ("a\u{0007}b", "a[U+0007]b"), ("a\u{2028}b", "a[U+2028]b"), ("a\rb", "a[U+000D]b"),
    ])
    func unseen(text: String, shown: String) {
        #expect(ApprovalText.visible(text) == shown)
        #expect(ApprovalText.line(text) == shown)
    }

    @Test("emoji and accents stay as they are", arguments: [
        "\u{2764}\u{FE0F}", "\u{1F469}\u{1F3FD}\u{200D}\u{1F680}", "\u{1F441}\u{FE0F}\u{200D}\u{1F5E8}\u{FE0F}",
        "1\u{FE0F}\u{20E3}", "\u{1F1EB}\u{1F1F7}", "\u{00A9}\u{FE0F}", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}",
        "e\u{0301}\u{0302}\u{0303}", "\u{65E5}\u{672C} \u{0639}\u{0631}",
    ])
    func kept(text: String) {
        #expect(Array(ApprovalText.visible(text).unicodeScalars) == Array(text.unicodeScalars))
    }

    @Test("a joiner or a colour mark that belongs to no emoji is written out", arguments: [
        ("\u{1F469}\u{200D}x", "\u{1F469}[U+200D]x"), ("\u{2764}\u{FE0F}\u{FE0F}", "\u{2764}\u{FE0F}[U+FE0F]"),
        ("\u{1F469}\u{200D}\u{200D}\u{1F680}", "\u{1F469}[U+200D][U+200D]\u{1F680}"), ("1\u{FE0F}", "1[U+FE0F]"),
        ("\u{1F1EB}\u{1F1F7}\u{FE0F}", "\u{1F1EB}\u{1F1F7}[U+FE0F]"),
    ])
    func loose(text: String, shown: String) {
        #expect(Array(ApprovalText.visible(text).unicodeScalars) == Array(shown.unicodeScalars))
    }

    @Test("a box gets a text without what can't be seen, and keeps what belongs to emoji and to other scripts", arguments: [
        ("a\u{200B}b\u{202E}c", "abc"), ("one\r\ntwo\u{2028}\tthree", "one\ntwo\n\tthree"),
        ("\u{1F469}\u{200D}\u{1F680} \u{2764}\u{FE0F}", "\u{1F469}\u{200D}\u{1F680} \u{2764}\u{FE0F}"),
        ("\u{645}\u{6CC}\u{200C}\u{62E}", "\u{645}\u{6CC}\u{200C}\u{62E}"), ("a\u{200C}b", "ab"),
    ])
    func withoutUnseen(text: String, kept: String) {
        #expect(Array(ApprovalText.withoutUnseen(text).unicodeScalars) == Array(kept.unicodeScalars))
    }

    @Test("under a box, only the lines that hold something unseen are shown, with it written out")
    func unseenLines() {
        #expect(ApprovalText.unseenLines("Hi Ada,\r\n\nSee you \u{1F469}\u{200D}\u{1F680}") == nil)
        #expect(ApprovalText.unseenLines("Hi Ada,\nto kai\u{200B}@example.org\nSam") == "to kai[U+200B]@example.org")
    }

    @Test("the fourth mark on one character and those after it are written out")
    func stacked() {
        let shown = ApprovalText.visible("e\u{0301}\u{0302}\u{0303}\u{0304}\u{0305}f\u{0301}")
        let expected = "e\u{0301}\u{0302}\u{0303}[U+0304][U+0305]f\u{0301}"
        #expect(Array(shown.unicodeScalars) == Array(expected.unicodeScalars))
    }

    @Test("blank space that would push text out of sight is said", arguments: [
        ("a" + String(repeating: "\n", count: 10) + "b", "a\n[9 empty lines]\nb"),
        ("a\n \n\t\n\n \u{00A0}\n\nb", "a\n[5 empty lines]\nb"),
        ("a" + String(repeating: "\r\n", count: 6) + "  b", "a\n[5 empty lines]\n  b"),
        ("a\n\n\n\n\nb", "a\n\n\n\n\nb"),
        (String(repeating: "\n", count: 8) + "b", "[8 empty lines]\nb"),
        ("a" + String(repeating: "\n", count: 8), "a\n[8 empty lines]"),
        ("a" + String(repeating: " ", count: 24) + "b", "a[24 spaces]b"),
        ("a" + String(repeating: " ", count: 20) + "b", "a" + String(repeating: " ", count: 20) + "b"),
        ("a\n" + String(repeating: "\u{3000}", count: 21) + "\nb", "a\n[21 spaces]\nb"),
    ])
    func blankSpace(text: String, shown: String) {
        #expect(ApprovalText.visible(text) == shown)
    }

    @Test("in a value of one line every line break is written out, and long gaps are still said")
    func oneLine() {
        #expect(ApprovalText.line("a\nb\tc\r\nd") == "a[U+000A]b[U+0009]c[U+000A]d")
        #expect(ApprovalText.line("a" + String(repeating: " ", count: 30) + "b") == "a[30 spaces]b")
    }

    /// Each makes one character of any length to Swift, or a run that has to be written out.
    static let slowUnits = [
        "\u{200C}", " \n", "\r\n\u{0301}", "\u{0301}", "\u{0301}\u{0323}", "\u{1F469}\u{200D}", "\u{1F3FB}", "\u{1100}",
        "\u{0915}\u{094D}", "\u{FF9E}", "\u{1F1EB}", "x", "x ",
    ]

    @Test("two hundred thousand characters take a moment, whatever they are", arguments: ApprovalTextTests.slowUnits)
    func long(unit: String) {
        let text = String(repeating: unit, count: 200_000 / unit.unicodeScalars.count)
        var pieces: [String] = []
        let took = ContinuousClock().measure {
            let shown = ApprovalText.visible(text)
            _ = ApprovalText.excerpt(shown)
            pieces = ApprovalText.pieces(shown)
        }
        #expect(!pieces.isEmpty)
        #expect(took < .seconds(20))
        // Small enough to draw, and each with places to break a line.
        #expect(pieces.allSatisfy { $0.unicodeScalars.count <= 1500 })
        #expect(pieces.allSatisfy { piece in piece.allSatisfy { character in character.unicodeScalars.count <= 12 } })
    }

    @Test("a character of too many parts shows the first ones and names the rest")
    func longCharacter() {
        let jamo = String(repeating: "\u{1100}", count: 15)
        #expect(ApprovalText.visible(jamo) == String(repeating: "\u{1100}", count: 12) + "[U+1100][U+1100][U+1100]")
        let four = Array(repeating: "\u{1F469}", count: 4).joined(separator: "\u{200D}")
        let shown = ApprovalText.visible(four + "\u{200D}\u{1F469}")
        #expect(Array(shown.unicodeScalars) == Array((four + "[U+200D]\u{1F469}").unicodeScalars))
    }

    @Test("a box gets no more marks on one character than can be told apart, and says which it left out")
    func marksInABox() {
        let hostile = "e" + String(repeating: "\u{0301}", count: 5) + "f"
        #expect(Array(ApprovalText.withoutUnseen(hostile).unicodeScalars) == Array("e\u{0301}\u{0301}\u{0301}f".unicodeScalars))
        let shown = ApprovalText.unseenLines("fine\n" + hostile)
        #expect(shown.map { Array($0.unicodeScalars) } == Array("e\u{0301}\u{0301}\u{0301}[U+0301][U+0301]f".unicodeScalars))
        // A joiner between the marks does not start the count again.
        let joined = "\u{628}" + String(repeating: "\u{64B}\u{200D}", count: 1000)
        #expect(ApprovalText.withoutUnseen(joined).unicodeScalars.count <= 8)
    }

    @Test("a proposal whose text would hold up the form can't be edited here, and any other can", arguments: [
        ("Hello \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", true),
        ("e" + String(repeating: "\u{0301}", count: 5000), false),
    ])
    func editable(text: String, canEdit: Bool) throws {
        let approval = try ApprovalFixture.checked(
            "things.add_todo", #"{"args":{"notes":"\#(text)","title":"Order rope"},"kind":"things.add_todo"}"#)
        #expect(EditForm.canEdit(approval) == canEdit)
        #expect(ApprovalContent(approval, clock: ApprovalFixture.clock) != nil)
    }

    @Test("a text cut in pieces parts a character only when it is longer than a piece")
    func piecesOfOneCharacter() {
        let whole = "a" + String(repeating: "\u{0301}", count: 4000)
        let pieces = ApprovalText.pieces("bb\n" + whole)
        #expect(pieces.map { $0.unicodeScalars.count } == [2, 1500, 1500, 1001])
        #expect(pieces.dropFirst().flatMap { Array($0.unicodeScalars) } == Array(whole.unicodeScalars))
    }

    @Test("two hundred thousand characters are cleared for a box in a moment too", arguments: ApprovalTextTests.slowUnits)
    func longInABox(unit: String) {
        let text = String(repeating: unit, count: 200_000 / unit.unicodeScalars.count)
        var kept = ""
        let took = ContinuousClock().measure {
            kept = ApprovalText.withoutUnseen(text)
            _ = ApprovalText.unseenLines(text)
        }
        switch unit {
        case "\u{200C}": #expect(kept.isEmpty)
        case "x", "x ": #expect(kept.unicodeScalars.count == 200_000)
        default: #expect(!kept.isEmpty)
        }
        #expect(took < .seconds(20))
    }

    @Test("a long run of marks is written out in full")
    func manyMarks() {
        let shown = ApprovalText.visible("e" + String(repeating: "\u{0301}", count: 1000))
        #expect(shown.unicodeScalars.count == 4 + 997 * 8)
        #expect(shown.hasSuffix("[U+0301][U+0301]"))
    }

    @Test("a text that hides its length is not shown whole", arguments: [
        "Hi" + String(repeating: "\u{200C}", count: 1000),
        // One character to Swift, and a thousand pictures on screen.
        String(repeating: "\u{1F469}\u{200D}", count: 1000) + "\u{1F469}",
    ])
    func hiddenLength(text: String) throws {
        let shown = ApprovalText.visible(text)
        let excerpt = try #require(ApprovalText.excerpt(shown))
        #expect(excerpt.start.unicodeScalars.count <= 421)
        // The start ends with a mark of its own, which is not of the text.
        #expect(excerpt.left == shown.unicodeScalars.count - (excerpt.start.unicodeScalars.count - 1))
    }

    @Test("a short text is shown whole, and a long one says it goes on")
    func excerpts() throws {
        #expect(ApprovalText.excerpt("Hello there.") == nil)
        let long = Array(repeating: "word", count: 400).joined(separator: " ")
        let excerpt = try #require(ApprovalText.excerpt(long))
        // 84 whole words and the spaces between them, out of 1,999 characters.
        #expect(excerpt.start == Array(repeating: "word", count: 84).joined(separator: " ") + "\u{2026}")
        #expect(excerpt.left == 1580)
        let lines = try #require(ApprovalText.excerpt(Array(repeating: "x", count: 40).joined(separator: "\n")))
        #expect(lines.start == Array(repeating: "x", count: 12).joined(separator: "\n") + "\u{2026}")
        #expect(lines.left == 56)
    }

    @Test("a long text without a space shows where it starts, and how much is left")
    func longWord() throws {
        let said = "Hi Ada, the notes are here: "
        let link = "https://example.com/notes?page=" + String(repeating: "a", count: 19_000)
        let excerpt = try #require(ApprovalText.excerpt(said + link))
        #expect(excerpt.start == String((said + link).prefix(420)) + "\u{2026}")
        #expect(excerpt.left == 28 + 31 + 19_000 - 420)

        let unspaced = try #require(ApprovalText.excerpt(String(repeating: "\u{65E5}", count: 1000)))
        #expect(unspaced.start == String(repeating: "\u{65E5}", count: 420) + "\u{2026}")
        #expect(unspaced.left == 580)
    }

    @Test("the reader's pieces hold the whole text and nothing else", arguments: [
        "one\n\ntwo\n", String(repeating: "no spaces", count: 900), "",
        Array(repeating: "A line of some length.", count: 500).joined(separator: "\n"),
    ])
    func pieces(text: String) {
        let pieces = ApprovalText.pieces(text)
        #expect(pieces.allSatisfy { $0.count <= 1500 })
        #expect(pieces.joined(separator: "").filter { $0 != "\n" } == text.filter { $0 != "\n" })
    }

    @Test("pieces are cut between lines, so joining them gives the text back")
    func cutsBetweenLines() {
        let text = (1...300).map { "Line \($0)\n" }.joined(separator: "\n")
        #expect(ApprovalText.pieces(text).count > 1)
        #expect(ApprovalText.pieces(text).joined(separator: "\n") == text)
    }
}

struct ApprovalWordsTests {
    @Test("the outcome never claims more than the gate reported", arguments: [
        (DecisionResult.Execution.executed, "email.send", "Sent."),
        (.executed, "things.add_todo", "Done."),
        (.refused, "email.send", "eido refused it. Nothing was sent."),
        (.refused, "file.move", "eido refused it. Nothing was changed."),
        (.failed, "email.send", "It did not go through. What eido did says why and what to do."),
        (.unknown, "email.reply", "Approved, but eido can't tell whether the email was sent. Look in Sent before you try again."),
        (.unknown, "calendar.create", "eido can't tell whether this went through. Check where it was going. eido won't do it again."),
    ])
    func outcomes(execution: DecisionResult.Execution, kind: String, text: String) {
        let outcome = ApprovalOutcome.approved(execution, kind: kind)
        #expect(outcome.text == text)
        #expect((outcome.state == .done) == (execution == .executed))
    }

    @Test("an approval the gate did not run is approved, not done")
    func notRun() {
        #expect(ApprovalOutcome.approved(nil, kind: "email.send").text == "Approved.")
    }

    @Test("the buttons that email an event's guests say that something is sent")
    func eventButtons() {
        #expect(ApprovalWords.button("calendar.edit") == "Send change")
        #expect(ApprovalWords.button("calendar.delete") == "Send cancellation")
    }

    @Test("an unknown kind keeps the name the gate sent and gets the plain button")
    func unknownKind() {
        #expect(ApprovalWords.describe("kite.fly") == "kite.fly")
        #expect(ApprovalWords.button("kite.fly") == "Approve")
        #expect(ApprovalWords.describe("things.add_todo") == "Things \u{00B7} Add a to-do")
    }
}
