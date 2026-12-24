import Foundation
import Testing

@testable import Eido

/// The Siri intent against a fake core: one read-only request to the voice route, the spoken
/// answer back, and no other route.
struct VoiceIntentTests {
    private func origin() throws -> ServerOrigin {
        try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
    }

    private func enrolled() throws -> MemorySettings {
        MemorySettings(origin: try origin(), isEnrolled: true)
    }

    private struct SentBody: Decodable, Equatable {
        let transcript: String
        let readOnly: Bool
    }

    @Test("a question posts a read-only turn to the voice route and speaks the answer")
    func answers() async throws {
        let transport = FakeTransport { _ in
            (200, Data(#"{"status":"answered","spoken":"Avery paid it on Monday."}"#.utf8))
        }
        let spoken = await VoiceReply.spoken(
            for: "  Did Avery pay the harbour invoice? ", store: try enrolled(), transport: transport)
        #expect(spoken == "Avery paid it on Monday.")
        #expect(transport.requests.count == 1)
        let request = try #require(transport.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "https://eido.example.invalid:8443/api/core/voice/turn")
        let body = try JSONDecoder().decode(SentBody.self, from: try #require(request.httpBody))
        #expect(body == SentBody(transcript: "Did Avery pay the harbour invoice?", readOnly: true))
    }

    @Test("the address of a card in an answer is not spoken")
    func cardAddress() async throws {
        let transport = FakeTransport { _ in
            (200, Data(#"{"status":"answered","spoken":"I can't do that here. Do it at Connections (/?open=connections)."}"#.utf8))
        }
        let spoken = await VoiceReply.spoken(for: "Connect my mail", store: try enrolled(), transport: transport)
        #expect(spoken == "I can't do that here. Do it at Connections.")
    }

    @Test("proposals in a response are ignored and lead to no further request")
    func ignoresProposals() async throws {
        let transport = FakeTransport { _ in
            let body = #"""
            {"status":"answered","spoken":"I've prepared that change.","proposals":[{"tool":"tool_limit_prepare"}]}
            """#
            return (200, Data(body.utf8))
        }
        let spoken = await VoiceReply.spoken(for: "Raise my limit", store: try enrolled(), transport: transport)
        #expect(spoken == "I've prepared that change.")
        #expect(transport.requests.map { $0.url?.path } == ["/api/core/voice/turn"])
    }

    @Test("a device that is not enrolled sends nothing")
    func notEnrolled() async throws {
        let transport = FakeTransport { _ in (200, Data()) }
        let store = MemorySettings(origin: try origin(), isEnrolled: false)
        let spoken = await VoiceReply.spoken(for: "Anything due?", store: store, transport: transport)
        #expect(spoken == "Open Eido on this iPhone to set it up first.")
        #expect(transport.requests.isEmpty)
    }

    @Test("after the owner locked the app, Siri sends nothing until Face ID opened it")
    func lockedByOwner() async throws {
        let transport = FakeTransport { _ in (200, Data(#"{"status":"answered","spoken":"Yes."}"#.utf8)) }
        let store = try enrolled()
        store.isLockedByOwner = true
        let spoken = await VoiceReply.spoken(for: "Anything due?", store: store, transport: transport)
        #expect(spoken == "Open Eido to sign in, then ask again.")
        #expect(transport.requests.isEmpty)
    }

    @Test("a blank question sends nothing")
    func blank() async throws {
        let transport = FakeTransport { _ in (200, Data()) }
        let spoken = await VoiceReply.spoken(for: "  ", store: try enrolled(), transport: transport)
        #expect(spoken == "What do you want to ask Eido?")
        #expect(transport.requests.isEmpty)
    }

    @Test(
        "a refusal or failure is spoken as such",
        arguments: [
            (401, "Open Eido to sign in, then ask again."),
            (403, "Open Eido to sign in, then ask again."),
            (503, "Eido couldn't answer that right now."),
        ])
    func refusals(status: Int, expected: String) async throws {
        let transport = FakeTransport { _ in (status, Data(#"{"error":{"code":"busy","message":"x"}}"#.utf8)) }
        let spoken = await VoiceReply.spoken(for: "Anything due?", store: try enrolled(), transport: transport)
        #expect(spoken == expected)
    }

    @Test("an unreachable core is spoken as such")
    func unreachable() async throws {
        let transport = FakeTransport { _ in throw URLError(.notConnectedToInternet) }
        let spoken = await VoiceReply.spoken(for: "Anything due?", store: try enrolled(), transport: transport)
        #expect(spoken == "I can't reach Eido right now.")
    }

    @Test("a question over 2000 characters is cut to 2000")
    func longQuestion() async throws {
        let transport = FakeTransport { _ in (200, Data(#"{"status":"no_match","spoken":"No."}"#.utf8)) }
        _ = await VoiceReply.spoken(
            for: String(repeating: "a", count: 2500), store: try enrolled(), transport: transport)
        let request = try #require(transport.requests.first)
        let body = try JSONDecoder().decode(SentBody.self, from: try #require(request.httpBody))
        #expect(body.transcript.count == 2000)
    }
}
