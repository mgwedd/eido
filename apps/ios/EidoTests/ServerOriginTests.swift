import Testing

@testable import Eido

struct ServerOriginTests {
    @Test("a port is part of the origin string; the host alone is the rpId")
    func port() throws {
        let origin = try #require(ServerOrigin(parsing: "https://Eido.Example.invalid:8443"))
        #expect(origin.string == "https://eido.example.invalid:8443")
        #expect(origin.rpId == "eido.example.invalid")
    }

    @Test("port 443 is dropped, as a browser serializes the origin")
    func defaultPort() throws {
        let origin = try #require(ServerOrigin(parsing: "https://eido.example.invalid:443"))
        #expect(origin.string == "https://eido.example.invalid")
    }

    @Test("a bare host is read as https")
    func bareHost() throws {
        #expect(ServerOrigin(parsing: " eido.example.invalid:8443 ")?.string == "https://eido.example.invalid:8443")
    }

    @Test("builds absolute URLs on the origin")
    func url() throws {
        let origin = try #require(ServerOrigin(parsing: "eido.example.invalid:8443"))
        #expect(origin.url("/api/gate/passkey/status")?.absoluteString == "https://eido.example.invalid:8443/api/gate/passkey/status")
    }

    @Test("rejects anything that is not a plain https origin", arguments: [
        "http://eido.example.invalid", "https://eido.example.invalid/queue", "https://eido.example.invalid?x=1",
        "https://user@eido.example.invalid", "https://eido.example.invalid#top", "", "ftp://eido.example.invalid",
    ])
    func rejects(input: String) {
        #expect(ServerOrigin(parsing: input) == nil)
    }
}
