import Foundation
import Testing

@testable import Eido

/// The Siri intent against a fake gate and core: the gate says whether the session runs, then core
/// gets one read-only request to the voice route, and no other route is asked.
struct VoiceIntentTests {
    private func origin() throws -> ServerOrigin {
        try #require(ServerOrigin(parsing: "https://eido.example.invalid:8443"))
    }

    private func enrolled() throws -> MemorySettings {
        MemorySettings(origin: try origin(), isEnrolled: true)
    }

    private static let status = "/api/gate/passkey/status"
    private static let voice = "/api/core/voice/turn"
    private static let now = Date(timeIntervalSince1970: 1_796_000_000)
    private static let running = #"{"enrolled":true,"revoked":false,"sessionExpiresAt":"2126-12-01T09:00:00.000Z"}"#

    /// A Mac whose gate gives `gate` for its status, and whose core answers the rest with `core`.
    private func mac(
        gate: String = Self.running, core: @escaping FakeTransport.Handler
    ) -> FakeTransport {
        FakeTransport { request in
            guard request.url?.path == Self.status else { return try core(request) }
            return (200, Data(gate.utf8))
        }
    }

    private func paths(_ transport: FakeTransport) -> [String?] { transport.requests.map { $0.url?.path } }

    private func reply(
        for question: String, store: MemorySettings, hasKey: Bool = true, transport: FakeTransport
    ) async -> String {
        await VoiceReply.spoken(
            for: question, store: store, signer: SoftwareSigner(hasKey: hasKey), transport: transport, now: Self.now)
    }

    private struct SentBody: Decodable, Equatable {
        let transcript: String
        let readOnly: Bool
    }

    @Test("once the gate says the session runs, a question posts a read-only turn to the voice route and speaks the answer")
    func answers() async throws {
        let transport = mac { _ in
            (200, Data(#"{"status":"answered","spoken":"Avery paid it on Monday."}"#.utf8))
        }
        let spoken = await reply(
            for: "  Did Avery pay the harbour invoice? ", store: try enrolled(), transport: transport)
        #expect(spoken == "Avery paid it on Monday.")
        #expect(paths(transport) == [Self.status, Self.voice])
        let request = try #require(transport.requests.last)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.absoluteString == "https://eido.example.invalid:8443/api/core/voice/turn")
        let body = try JSONDecoder().decode(SentBody.self, from: try #require(request.httpBody))
        #expect(body == SentBody(transcript: "Did Avery pay the harbour invoice?", readOnly: true))
    }

    @Test("the address of a card in an answer is not spoken")
    func cardAddress() async throws {
        let transport = mac { _ in
            (200, Data(#"{"status":"answered","spoken":"I can't do that here. Do it at Connections (/?open=connections)."}"#.utf8))
        }
        let spoken = await reply(for: "Connect my mail", store: try enrolled(), transport: transport)
        #expect(spoken == "I can't do that here. Do it at Connections.")
    }

    @Test("proposals in a response are ignored and lead to no further request")
    func ignoresProposals() async throws {
        let transport = mac { _ in
            let body = #"""
            {"status":"answered","spoken":"I've prepared that change.","proposals":[{"tool":"tool_limit_prepare"}]}
            """#
            return (200, Data(body.utf8))
        }
        let spoken = await reply(for: "Raise my limit", store: try enrolled(), transport: transport)
        #expect(spoken == "I've prepared that change.")
        #expect(paths(transport) == [Self.status, Self.voice])
    }

    @Test("a device that is not enrolled sends nothing")
    func notEnrolled() async throws {
        let transport = mac { _ in (200, Data()) }
        let store = MemorySettings(origin: try origin(), isEnrolled: false)
        let spoken = await reply(for: "Anything due?", store: store, transport: transport)
        #expect(spoken == "Open Eido on this iPhone to set it up first.")
        #expect(transport.requests.isEmpty)
    }

    @Test("after the owner locked the app, Siri sends nothing until Face ID opened it")
    func lockedByOwner() async throws {
        let transport = mac { _ in (200, Data(#"{"status":"answered","spoken":"Yes."}"#.utf8)) }
        let store = try enrolled()
        store.isLockedByOwner = true
        let spoken = await reply(for: "Anything due?", store: store, transport: transport)
        #expect(spoken == "Open Eido to sign in, then ask again.")
        #expect(transport.requests.isEmpty)
    }

    @Test(
        "without a running session at the gate, core is asked nothing and the owner is sent to the app",
        arguments: [
            // The session ended, or this iPhone was removed while another device stays.
            #"{"enrolled":true,"revoked":false,"sessionExpiresAt":null}"#,
            // This iPhone was the only device, and it was removed.
            #"{"enrolled":false,"revoked":true,"sessionExpiresAt":null}"#,
            // Its time is over: `now` is 2026-11-30.
            #"{"enrolled":true,"revoked":false,"sessionExpiresAt":"2026-11-01T09:00:00.000Z"}"#,
            #"{"enrolled":true,"revoked":false,"sessionExpiresAt":"soon"}"#,
            "{}",
        ])
    func noSession(gate: String) async throws {
        let transport = mac(gate: gate) { _ in (200, Data(#"{"status":"answered","spoken":"Yes."}"#.utf8)) }
        let spoken = await reply(for: "What did Ada write today?", store: try enrolled(), transport: transport)
        #expect(spoken == "Open Eido to sign in, then ask again.")
        #expect(paths(transport) == [Self.status])
    }

    @Test("when the gate can't be reached or fails, core is asked nothing", arguments: [nil, 401, 502] as [Int?])
    func noAnswerFromGate(status: Int?) async throws {
        let transport = FakeTransport { request in
            guard request.url?.path == Self.status else {
                return (200, Data(#"{"status":"answered","spoken":"Yes."}"#.utf8))
            }
            guard let status else { throw URLError(.timedOut) }
            return (status, Data())
        }
        let spoken = await reply(for: "Anything due?", store: try enrolled(), transport: transport)
        #expect(spoken == "Open Eido to sign in, then ask again.")
        #expect(paths(transport) == [Self.status])
    }

    @Test("without this iPhone's key nothing is sent, whatever session is left")
    func noKey() async throws {
        let transport = mac { _ in (200, Data(#"{"status":"answered","spoken":"Yes."}"#.utf8)) }
        let spoken = await reply(for: "Anything due?", store: try enrolled(), hasKey: false, transport: transport)
        #expect(spoken == "Open Eido to sign in, then ask again.")
        #expect(transport.requests.isEmpty)
    }

    @Test("locking the app while the gate or core is answering keeps the answer from being spoken")
    func lockedMeanwhile() async throws {
        for path in [Self.status, Self.voice] {
            let store = try enrolled()
            let transport = FakeTransport { request in
                if request.url?.path == path { store.isLockedByOwner = true }
                let answer = #"{"status":"answered","spoken":"Yes."}"#
                return (200, Data((request.url?.path == Self.status ? Self.running : answer).utf8))
            }
            let spoken = await reply(for: "Anything due?", store: store, transport: transport)
            #expect(spoken == "Open Eido to sign in, then ask again.")
            #expect(transport.requests.last?.url?.path == path)
        }
    }

    @Test("the iPhone itself has to be unlocked, whatever other device the question came from")
    func needsUnlockedPhone() {
        guard case .requiresLocalDeviceAuthentication = AskEidoIntent.authenticationPolicy else {
            Issue.record("the policy is \(AskEidoIntent.authenticationPolicy)")
            return
        }
    }

    @Test("a blank question sends nothing")
    func blank() async throws {
        let transport = mac { _ in (200, Data()) }
        let spoken = await reply(for: "  ", store: try enrolled(), transport: transport)
        #expect(spoken == "What do you want to ask eido?")
        #expect(transport.requests.isEmpty)
    }

    @Test(
        "a refusal or failure is spoken as such",
        arguments: [
            (401, "Open Eido to sign in, then ask again."),
            (403, "Open Eido to sign in, then ask again."),
            (503, "eido couldn't answer that right now."),
        ])
    func refusals(status: Int, expected: String) async throws {
        let transport = mac { _ in (status, Data(#"{"error":{"code":"busy","message":"x"}}"#.utf8)) }
        let spoken = await reply(for: "Anything due?", store: try enrolled(), transport: transport)
        #expect(spoken == expected)
    }

    @Test("an unreachable core is spoken as such")
    func unreachable() async throws {
        let transport = mac { _ in throw URLError(.notConnectedToInternet) }
        let spoken = await reply(for: "Anything due?", store: try enrolled(), transport: transport)
        #expect(spoken == "I can't reach eido right now.")
    }

    @Test("a question over 2000 characters is cut to 2000")
    func longQuestion() async throws {
        let transport = mac { _ in (200, Data(#"{"status":"no_match","spoken":"No."}"#.utf8)) }
        _ = await reply(
            for: String(repeating: "a", count: 2500), store: try enrolled(), transport: transport)
        let request = try #require(transport.requests.last)
        let body = try JSONDecoder().decode(SentBody.self, from: try #require(request.httpBody))
        #expect(body.transcript.count == 2000)
    }
}
