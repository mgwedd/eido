import Foundation

/// One place a detail stands in the text, in UTF-16 units of the text as it was sent.
struct CleanSpan: Decodable, Equatable, Sendable {
    let from: Int
    let to: Int
}

/// One private detail the Mac found (`GateCleanDetail`).
struct CleanDetail: Decodable, Equatable, Identifiable, Sendable {
    enum Kind: String, Sendable { case secret, own, numbers, sensitive, contact, amounts, people, when, other }

    /// Its number in this text's stand-ins. 0 for a password.
    let n: Int
    let kind: Kind
    let type: String
    /// The real words. Always empty for a password.
    let value: String
    let spans: [CleanSpan]
    /// Where on the dial it is hidden: there and past it. 0: at every setting.
    let at: Int

    init(n: Int, kind: Kind, type: String, value: String, spans: [CleanSpan], at: Int) {
        self.n = n
        self.kind = kind
        self.type = type
        self.value = value
        self.spans = spans
        self.at = at
    }

    private enum Keys: String, CodingKey { case n, kind, type, value, spans, at }

    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        let number = try fields.decode(Int.self, forKey: .n)
        let found = Kind(rawValue: try fields.decode(String.self, forKey: .kind)) ?? .other
        let words = try fields.decodeIfPresent(String.self, forKey: .value) ?? ""
        // What has no number can't be put back, so it is treated as a password whatever it is called.
        let isSecret = found == .secret || number < 1
        guard isSecret || !words.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .value, in: fields, debugDescription: "a detail with no value")
        }
        n = isSecret ? 0 : number
        kind = isSecret ? .secret : found
        type = try fields.decode(String.self, forKey: .type)
        value = isSecret ? "" : words
        spans = try fields.decode([CleanSpan].self, forKey: .spans)
        at = try fields.decode(Int.self, forKey: .at)
    }

    var isSecret: Bool { kind == .secret }
    var id: String { isSecret ? "password at \(spans.first?.from ?? 0)" : "\(n)" }
    /// The same for the same words after the text was checked again, even under other numbers.
    var key: String { "\(type)|\(value)" }
}

/// One pair of the way back: a stand-in's number and what it stands for (`GateCleanItem`).
struct CleanItem: Codable, Equatable, Sendable {
    let n: Int
    let type: String
    let value: String

    /// Nil for a password: it never enters the way back.
    init?(_ detail: CleanDetail) {
        guard !detail.isSecret else { return nil }
        n = detail.n
        type = detail.type
        value = detail.value
    }
}

struct CleanFound: Decodable, Equatable, Sendable {
    let letters: String
    let details: [CleanDetail]
}

struct CleanName: Codable, Equatable, Sendable {
    let type: String
    let value: String
}

struct CleanNames: Decodable, Equatable, Sendable {
    let names: [CleanName]
    /// False when the model did not read all of the text, so a name may be missed.
    let complete: Bool
}

struct CleanFindRequest: Encodable, Sendable {
    let text: String
    let names: [CleanName]?
    let words: [String]?
    let letters: String?
    let numbered: [CleanItem]?
}

struct CleanSaveRequest: Encodable, Equatable, Sendable {
    let letters: String
    let days: Int
    let items: [CleanItem]
}

/// One saved text as the list shows it (`GateCleanShare`).
struct CleanShare: Decodable, Equatable, Identifiable, Sendable {
    let letters: String
    let savedAt: String
    let expiresAt: String
    let count: Int
    let preview: [String]

    var id: String { letters }
}

struct CleanRestoreRequest: Encodable, Sendable {
    /// The text on the screen, saved or not.
    struct Open: Encodable, Equatable, Sendable {
        let letters: String
        let items: [CleanItem]
        let shared: String
    }

    let text: String
    let picked: String?
    /// Other saved texts the owner said may come back too.
    let also: [String]?
    let open: Open?
}

/// An answer with the details back in it (`GateCleanRestored`).
struct CleanRestored: Decodable, Equatable, Sendable {
    struct Piece: Decodable, Equatable, Sendable {
        enum Kind: String, Decodable, Sendable {
            case text, back, ask, left

            /// A kind this app does not know is shown as it came.
            init(from decoder: any Decoder) throws {
                let raw = try decoder.singleValueContainer().decode(String.self)
                self = Kind(rawValue: raw) ?? .left
            }
        }

        let kind: Kind
        /// The stretch of the answer as it was pasted.
        let raw: String
        /// What stands there now. For a near miss, the detail it may mean.
        let text: String
        let standIn: String?
        let why: String?
    }

    struct Text: Decodable, Equatable, Sendable {
        let letters: String
        /// How many details were put back.
        let back: Int
        let savedAt: String?
        let preview: [String]
    }

    struct Gone: Decodable, Equatable, Sendable {
        let letters: String
        let savedAt: String
        let deletedAt: String
    }

    let pieces: [Piece]
    let found: [Text]
    /// Other saved texts the answer names. Their details stay out until the owner lets them in.
    let others: [CleanShare]
    let gone: [Gone]
    let unused: [String]
    /// Stand-ins are there, but none says which text it belongs to.
    let pick: Bool
}

/// The Mac's side of "Clean a text". Finding, numbering and restoring all happen there.
struct CleanClient: Sendable {
    let api: APIClient

    func find(_ request: CleanFindRequest) async throws -> CleanFound {
        try await api.post("/api/gate/clean/find", body: request)
    }

    /// People, companies and places. The local model reads the text, so this can take a while.
    func names(in text: String) async throws -> CleanNames {
        struct Request: Encodable { let text: String }
        return try await api.post("/api/core/clean/names", body: Request(text: text), timeout: 120)
    }

    func save(_ request: CleanSaveRequest) async throws -> [CleanShare] {
        let list: Shares = try await api.post("/api/gate/clean/save", body: request)
        return list.shares
    }

    func saved() async throws -> [CleanShare] {
        let list: Shares = try await api.get("/api/gate/clean/saved")
        return list.shares
    }

    func delete(_ letters: String) async throws -> [CleanShare] {
        struct Request: Encodable { let letters: String }
        let list: Shares = try await api.post("/api/gate/clean/delete", body: Request(letters: letters))
        return list.shares
    }

    func restore(_ request: CleanRestoreRequest) async throws -> CleanRestored {
        try await api.post("/api/gate/clean/restore", body: request)
    }

    private struct Shares: Decodable { let shares: [CleanShare] }
}
