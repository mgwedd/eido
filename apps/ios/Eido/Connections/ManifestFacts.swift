import Foundation

/// JSON as RFC 8785 writes it: keys in order, no spaces. The gate sends every payload like this.
enum CanonicalJSON {
    static func text(_ value: JSONValue) -> String {
        switch value {
        case .null: "null"
        case .bool(let flag): flag ? "true" : "false"
        case .number(let number): self.number(number)
        case .string(let text): ApprovalChallenge.quoted(text)
        case .array(let items): "[" + items.map(text).joined(separator: ",") + "]"
        case .object(let members):
            "{" + members.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
                .map { ApprovalChallenge.quoted($0.key) + ":" + text($0.value) }
                .joined(separator: ",") + "}"
        }
    }

    /// Whole numbers are written without a fraction. The settings payloads hold no others.
    private static func number(_ value: Double) -> String {
        value == value.rounded() && abs(value) < 9_007_199_254_740_992 ? String(Int64(value)) : String(value)
    }
}

/// Everything a connection's rules allow, one line each, as the gate lists them (`manifestFacts`
/// in `packages/schemas`). The iPhone makes the list again from the rules it is about to sign, and
/// holds the gate's list of changes against it.
enum ManifestFacts {
    private static let longest = 500

    /// Nil when the text is not a connection's rules.
    static func of(_ manifest: JSONValue) -> Set<String>? {
        guard let all = manifest.members, let operations = manifest["operations"]?.items,
              let sign = manifest["auth"]?.members, let network = manifest["egress"]?.members,
              let places = Self.places(manifest)
        else { return nil }
        var facts: [String] = []
        for operation in operations {
            guard let name = operation["name"]?.string, let terms = operation.members else { return nil }
            facts.append(name)
            facts += lines("\(name): ", terms, without: ["name", "routes"])
        }
        facts += lines("network: ", network, without: ["hosts"])
        facts += lines("sign-in: ", sign, without: ["scopes"])
        facts += lines("", all, without: ["operations", "auth", "egress", "name", "version", "description"])
        return Set(facts.flatMap(parts)).union(places)
    }

    /// Where the rules let a connection go and what it signs in for: its network hosts, its sign-in
    /// scopes and each tool's own routes, in that order. Nil when the text is not a connection's rules.
    static func places(_ manifest: JSONValue) -> [String]? {
        guard let operations = manifest["operations"]?.items, let scopes = manifest["auth"]?["scopes"]?.strings,
              let hosts = manifest["egress"]?["hosts"]?.items else { return nil }
        var facts: [String] = []
        for entry in hosts {
            guard let host = entry["host"]?.string, let methods = entry["methods"]?.strings,
                  let prefixes = entry["pathPrefixes"]?.strings else { return nil }
            facts += prefixes.map { "network: \(methods.joined(separator: ", ")) \(host)\($0) and below" }
        }
        facts += scopes.map { "sign-in: \($0)" }
        for operation in operations {
            guard let name = operation["name"]?.string else { return nil }
            for route in operation["routes"]?.items ?? [] {
                guard let method = route["method"]?.string, let host = route["host"]?.string,
                      let path = route["pathPattern"]?.string else { return nil }
                facts.append("\(name): \(method) \(host)\(path)")
            }
        }
        return facts.flatMap(parts)
    }

    private static func lines(_ prefix: String, _ members: [String: JSONValue], without skipped: [String]) -> [String] {
        members.filter { !skipped.contains($0.key) }.map { "\(prefix)\($0.key) \(CanonicalJSON.text($0.value))" }
    }

    /// A line too long to show whole, in numbered parts, cut where JavaScript cuts it.
    private static func parts(_ fact: String) -> [String] {
        let units = Array(fact.utf16)
        guard units.count > longest else { return [fact] }
        let name = String(decoding: units.prefix(60), as: UTF16.self)
        let size = longest - name.utf16.count - 20
        return stride(from: 0, to: units.count, by: size).enumerated().map { index, start in
            let text = String(decoding: units[start..<min(start + size, units.count)], as: UTF16.self)
            return "\(name)… (part \(index + 1)) \(text)"
        }
    }

    /// The same line with the keys of any JSON in it in order. The gate writes some lines from a
    /// file whose keys come in another order, and the same value must read as the same line.
    static func inOrder(_ line: String) -> String {
        for (index, character) in zip(line.indices, line) where character == "{" || character == "[" {
            guard index > line.startIndex, line[line.index(before: index)] == " " else { continue }
            if let value = try? StrictJSON.parse(String(line[index...])) {
                return String(line[..<index]) + CanonicalJSON.text(value)
            }
        }
        return line
    }

    /// The lines that differ between two lists, each written with its keys in order.
    static func changes(added: [String], removed: [String]) -> (added: [String], removed: [String]) {
        let new = added.map(inOrder), gone = removed.map(inOrder)
        let same = Set(new).intersection(gone)
        return (new.filter { !same.contains($0) }, gone.filter { !same.contains($0) })
    }
}
