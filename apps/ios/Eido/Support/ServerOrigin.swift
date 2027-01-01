import Foundation

/// The address Eido is served from on the tailnet, for example `https://eido.example.ts.net:8443`.
///
/// The gate compares the origin in every signed `clientDataJSON` exactly, port included, and uses
/// the host without a port as the relying party id.
struct ServerOrigin: Equatable, Sendable {
    let host: String
    let port: Int?

    /// A host the app itself names.
    init(host: String) {
        self.host = host
        port = nil
    }

    /// Accepts `https://host[:port]` or a bare `host[:port]`. Nil for any other scheme, a path,
    /// query, fragment or credentials.
    init?(parsing input: String) {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("://") { text = "https://" + text }
        guard let components = URLComponents(string: text),
              components.scheme?.lowercased() == "https",
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/"
        else { return nil }
        self.host = host
        // https on 443 serializes without a port, as a browser's origin does.
        self.port = components.port == 443 ? nil : components.port
    }

    /// The origin as a browser serializes it, for example `https://host:8443`.
    var string: String {
        port.map { "https://\(host):\($0)" } ?? "https://\(host)"
    }

    var rpId: String { host }

    /// An absolute URL for a path such as `/api/gate/auth/login`.
    func url(_ path: String) -> URL? {
        URL(string: string + path)
    }
}
