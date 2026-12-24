import Foundation
import Testing

@testable import Eido

struct StrictJSONTests {
    @Test("a payload reads into its fields")
    func reads() throws {
        let value = try StrictJSON.parse(#" {"kind":"email.send","n":-1.5e2,"on":true,"none":null,"to":["a","b"]} "#)
        #expect(value == ["kind": "email.send", "n": -150, "on": true, "none": .null, "to": ["a", "b"]])
    }

    @Test("escapes read as the characters they stand for, surrogate pairs included")
    func escapes() throws {
        #expect(try StrictJSON.parse(#""\"\\\/\b\f\n\r\t\u00e9\uD83D\uDE00""#)
            == .string("\"\\/\u{08}\u{0C}\n\r\té😀"))
    }

    @Test("a repeated key is refused, however it is written", arguments: [
        #"{"to":"a@example.com","to":"b@example.com"}"#,
        #"{"to":"a@example.com","\u0074o":"b@example.com"}"#,
        #"{"args":{"é":1,"é":2}}"#,
    ])
    func repeatedKey(text: String) {
        #expect(throws: StrictJSON.Problem.repeatedKey) { try StrictJSON.parse(text) }
    }

    @Test("text with more than one reading, or none, is refused", arguments: [
        "", "{", "[1,]", "{\"a\":1,}", "{'a':1}", "{\"a\":1} {\"b\":2}", "01", "1.", ".5", "+1", "1e", "NaN",
        "tru", "\"a", "\"\u{01}\"", #""\uD83D""#, #""\uDE00""#, #""\uD83Dx""#, #""\q""#, #""\u12G4""#, "1e999",
        "/* note */ 1", "\u{FEFF}1",
    ])
    func malformed(text: String) {
        #expect(throws: StrictJSON.Problem.malformed) { try StrictJSON.parse(text) }
    }

    @Test("nesting deeper than the limit is refused, and the limit itself is read")
    func depth() throws {
        let limit = StrictJSON.maxDepth
        _ = try StrictJSON.parse(String(repeating: "[", count: limit) + "1" + String(repeating: "]", count: limit))
        #expect(throws: StrictJSON.Problem.tooDeep) {
            try StrictJSON.parse(String(repeating: "[", count: limit + 1) + "1" + String(repeating: "]", count: limit + 1))
        }
    }
}
