import Foundation
import Testing

@testable import Eido

/// One document: which routes it is read from, its facts, its text and its way to the Trash.
@MainActor
struct LibraryDocumentTests {
    private func core(_ handler: @escaping FakeTransport.Handler) throws -> CoreClient {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid"))
        return CoreClient(api: APIClient(origin: origin, transport: FakeTransport(handler)))
    }

    private nonisolated static func document(mime: String) -> Data {
        Data(#"""
        {"document":{"sha256":"d1","name":"Slip","source":"gmail","sourceRef":"r","mime":"\#(mime)","type":null,
        "typeSource":null,"entity":{"id":"e1","kind":"personal","name":"Sam","tag":"p"},
        "ingestedAt":"2026-12-01T09:00:00Z","occurredAt":null,"keyFacts":[]},
        "lines":[{"n":1,"start":0,"text":"Hello"}],"highlight":null,"extractions":[]}
        """#.utf8)
    }

    private nonisolated static func thread(holding id: String) -> Data {
        Data(#"""
        {"kind":"mail","subject":"Slip","account":null,"total":1,"messages":[{"documentId":"\#(id)","fromOwner":false,
        "sender":{"name":"Ada Moreau","address":"ada@example.com"},"to":[],"cc":[],"date":null,"text":"Hello",
        "textCut":false,"unread":null,"attachments":[{"documentId":null,"name":"map.png","mime":null}],
        "signals":[{"kind":"link_mismatch","detail":"a.example"}]}]}
        """#.utf8)
    }

    private func page(_ read: DocumentRead) throws -> DocumentPage {
        guard case .found(let page) = read else { throw APIError.invalidResponse }
        return page
    }

    @Test("a message brings its sender, files and warnings from its thread")
    func message() async throws {
        let core = try core { request in
            request.url?.path == "/api/core/mail/thread" ? (200, Self.thread(holding: "d1")) : (200, Self.document(mime: "message/rfc822"))
        }
        let read = try await DocumentRead.read("d1", core: core)
        let page = try page(read)
        #expect(page.message?.sender.address == "ada@example.com")
        #expect(page.message?.attachments.map(\.name) == ["map.png"])
        #expect(page.warnings == [MailWarning(kind: "link_mismatch", detail: "a.example")])
    }

    @Test("a message its thread leaves out is checked by itself")
    func oldMessage() async throws {
        let core = try core { request in
            switch request.url?.path {
            case "/api/core/mail/thread": (200, Self.thread(holding: "newer"))
            case "/api/core/mail/d1/signals": (200, Data(#"{"signals":[{"kind":"spf_fail"}]}"#.utf8))
            default: (200, Self.document(mime: "message/rfc822"))
            }
        }
        let read = try await DocumentRead.read("d1", core: core)
        let page = try page(read)
        #expect(page.message == nil)
        #expect(page.warnings == [MailWarning(kind: "spf_fail", detail: nil)])
    }

    @Test("a message that can't be checked is not shown as clean")
    func uncheckedMessage() async throws {
        let core = try core { request in
            request.url?.path.hasPrefix("/api/core/mail/") == true ? (500, Data()) : (200, Self.document(mime: "message/rfc822"))
        }
        let read = try await DocumentRead.read("d1", core: core)
        #expect(try page(read).warnings == nil)
    }

    @Test("a file asks for no thread and has no warnings")
    func file() async throws {
        let core = try core { request in
            request.url?.path == "/api/core/documents/d1" ? (200, Self.document(mime: "application/pdf")) : (500, Data())
        }
        let read = try await DocumentRead.read("d1", core: core)
        #expect(try page(read).warnings == [])
    }

    @Test("a document core no longer has is gone, not failed")
    func gone() async throws {
        let core = try core { _ in (404, Data()) }
        #expect(try await DocumentRead.read("d1", core: core) == .gone)
    }

    @Test("facts come from exact minor units and say when nobody confirmed them")
    func facts() throws {
        let json = #"""
        [{"fields":[
        {"field":"amount","raw":"$1,412.80 due","value":{"amount_minor":141280,"currency":"USD"},"verified":true},
        {"field":"due_date","raw":"the fifth","value":"2027-01-05","verified":false},
        {"field":"party","raw":"Harbor Marina","value":null,"verified":false}]},
        {"fields":[{"field":"party","raw":"Harbor Marina","value":null,"verified":true},
        {"field":"some_new_field","raw":"x","value":12,"verified":true}]}]
        """#
        let extractions = try JSONDecoder().decode([StoredDocument.Extraction].self, from: Data(json.utf8))
        let now = try #require(ISODate.parse("2026-12-24T12:00:00Z"))
        #expect(DocumentText.facts(of: extractions, now: now, locale: Locale(identifier: "en_US")) == [
            .init(label: "Total", value: "$1,412.80", isConfirmed: true),
            .init(label: "Due", value: "Jan 5, 2027", isConfirmed: false),
            .init(label: "From", value: "Harbor Marina", isConfirmed: true),
            .init(label: "Also", value: "x", isConfirmed: true),
        ])
    }

    @Test("a long text is cut at line ends, and a line that is too long inside")
    func pages() {
        #expect(DocumentText.pages(["aaaa", "bbbb", "cc"], length: 9) == ["aaaa\nbbbb", "cc"])
        #expect(DocumentText.pages(["abcdefgh"], length: 3) == ["abc", "def", "gh"])
        #expect(DocumentText.pages(["a", "", "b"], length: 100) == ["a\n\nb"])
        #expect(DocumentText.pages([]).isEmpty)
    }

    @Test("a sender is always shown with the address, whatever name it gives itself")
    func party() {
        #expect(DocumentText.party(.init(name: "Harbor Marina", address: "x@example.org")) == "Harbor Marina, x@example.org")
        #expect(DocumentText.party(.init(name: nil, address: nil)) == "Unknown sender")
    }

    // MARK: To the Trash

    @Test("a file's place is read in both ways core writes it, and only for files")
    func location() {
        let new = FileLocation(source: "local-folder", sourceRef: #"["docs","boat/lease.pdf"]"#)
        let old = FileLocation(source: "files", sourceRef: "docs/boat/lease.pdf")
        #expect(new?.root == "docs")
        #expect(new?.path == "boat/lease.pdf")
        #expect(new == old)
        #expect(FileLocation(source: "gmail", sourceRef: "docs/lease.pdf") == nil)
        #expect(FileLocation(source: "files", sourceRef: "lease.pdf") == nil)
    }

    private func ask(status: Int, body: String) async throws -> TrashRequest {
        let core = try core { request in
            let sent = request.httpBody.flatMap { try? JSONDecoder().decode(JSONValue.self, from: $0) }
            let wanted: JSONValue = [
                "origin": "reactive", "intent": ["kind": "file.delete", "args": ["root": "docs", "path": "lease.pdf"]],
            ]
            guard request.url?.path == "/api/core/intents", sent == wanted else { return (400, Data()) }
            if status == 0 { throw URLError(.timedOut) }
            return (status, Data(body.utf8))
        }
        let request = TrashRequest()
        let file = try #require(FileLocation(source: "files", sourceRef: "docs/lease.pdf"))
        await request.ask(file, core: core, onRefused: { false })
        return request
    }

    @Test("asking to move a file only puts it in line, and no answer is not called a failure")
    func trash() async throws {
        #expect(try await ask(status: 200, body: #"{"id":"i1","tier":"approval","state":"pending"}"#).state == .waiting("i1"))
        #expect(try await ask(status: 200, body: #"{"id":"i1","tier":"forbidden","state":"rejected"}"#).state == .refused)
        #expect(try await ask(status: 422, body: "{}").state == .refused)
        #expect(try await ask(status: 0, body: "").state == .unknown)
    }

    @Test("a proposal that leaves the list was answered")
    func answered() async throws {
        let request = try await ask(status: 200, body: #"{"id":"i1","tier":"approval","state":"pending"}"#)
        request.waitingChanged(from: [], to: ["i1"])
        #expect(request.state == .waiting("i1"))
        request.waitingChanged(from: ["i1", "i2"], to: ["i2"])
        #expect(request.state == .answered("i1"))
    }
}
