import Foundation
import Testing

@testable import Eido

struct SpokenTextTests {
    private func answer(
        _ text: String, status: String = "answered", tags: [String] = ["M1"], reason: String? = nil,
        truncated: Bool = false, route: String? = nil, label: String = "x"
    ) throws -> AskAnswer {
        let citations = tags.map {
            #"{"tag":"\#($0)","documentId":"d","source":"mail","sourceRef":"r","injectionSuspected":false}"#
        }.joined(separator: ",")
        let reasonJSON = reason.map { #","reason":"\#($0)""# } ?? ""
        let routeJSON = route.map { #","route":"\#($0)""# } ?? ""
        let json = """
        {"status":"\(status)","answer":"\(text)","citations":[\(citations)],"coverage":{"searched":1,"matched":1,
        "readInFull":1,"label":"\(label)"},"figures":[],"possiblyTruncated":\(truncated)\(reasonJSON)\(routeJSON)}
        """
        return try JSONDecoder().decode(AskAnswer.self, from: Data(json.utf8))
    }

    @Test("cited tags are dropped and the punctuation after them closes up")
    func dropsTags() throws {
        let spoken = SpokenText.make(from: try answer("Due Friday [M1], paid Monday [M2]. Done [M1]!", tags: ["M1", "M2"]))
        #expect(spoken == "Due Friday, paid Monday. Done!")
    }

    @Test("bracketed text that is not a cited tag is read as written")
    func keepsOtherBrackets() throws {
        #expect(SpokenText.make(from: try answer("See [X9] now [M1].")) == "See [X9] now.")
    }

    @Test("a no-match answer with no text speaks the reason, else the default sentence")
    func noMatch() throws {
        #expect(SpokenText.make(from: try answer("", status: "no_match", tags: [], reason: "No mail from Sam.")) == "No mail from Sam.")
        #expect(SpokenText.make(from: try answer("", status: "no_match", tags: [])) == "Nothing in your mail, calendar or files matched.")
    }

    @Test("a possibly cut-short answer says so after the text")
    func truncated() throws {
        #expect(SpokenText.make(from: try answer("Three invoices [M1].", truncated: true)) == "Three invoices. This answer may be cut short.")
    }

    @Test("line breaks and runs of spaces become single spaces")
    func whitespace() throws {
        #expect(SpokenText.make(from: try answer("One.\\n\\n  Two  [M1] .")) == "One. Two.")
    }

    @Test("a chat reply is read as written, with no coverage sentence")
    func chatReply() throws {
        let chat = try answer("Hello, how can I help?", tags: [], route: "chat", label: "nothing searched")
        #expect(SpokenText.make(from: chat) == "Hello, how can I help?")
    }
}
