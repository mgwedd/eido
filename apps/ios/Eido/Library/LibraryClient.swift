import Foundation

/// One page of a list, and where the next one starts. Nil: this was the last.
struct ListPage<Item: Sendable>: Sendable {
    let items: [Item]
    let nextOffset: Int?
}

/// One stored document as the list and the reader show it (`CoreApiDocumentSummary`).
struct DocumentSummary: Decodable, Equatable, Identifiable, Sendable {
    struct Entity: Decodable, Equatable, Sendable {
        let id: String
        let name: String
    }

    let sha256: String
    let name: String?
    let source: String
    let sourceRef: String
    let mime: String
    let type: String?
    let entity: Entity
    let ingestedAt: String
    let occurredAt: String?

    var id: String { sha256 }
}

/// One document with its text and what core read from it (`CoreApiDocumentView`).
struct StoredDocument: Decodable, Equatable, Sendable {
    struct Line: Decodable, Equatable, Sendable { let text: String }
    struct Extraction: Decodable, Equatable, Sendable { let fields: [DocumentField] }

    struct Linked: Decodable, Equatable, Sendable {
        struct Obligation: Decodable, Equatable, Identifiable, Sendable {
            let id: Int
            let action: String
            let party: String?
            let dueAt: String?
        }

        struct Document: Decodable, Equatable, Identifiable, Sendable {
            let sha256: String
            let name: String?
            let source: String
            var id: String { sha256 }
        }

        let obligations: [Obligation]
        let documents: [Document]
    }

    let document: DocumentSummary
    let lines: [Line]
    let extractions: [Extraction]
    let linked: Linked?
}

/// One fact core read from a document (`CoreApiDocumentField`).
struct DocumentField: Decodable, Equatable, Sendable {
    enum Value: Decodable, Equatable, Sendable {
        case money(minor: Int, currency: String)
        case text(String)
        /// A value of a kind this app does not know. The words from the document stand in for it.
        case other

        private struct Money: Decodable {
            let amount_minor: Int
            let currency: String
        }

        init(from decoder: any Decoder) throws {
            if let money = try? Money(from: decoder) {
                self = .money(minor: money.amount_minor, currency: money.currency)
            } else if let text = try? decoder.singleValueContainer().decode(String.self) {
                self = .text(text)
            } else {
                self = .other
            }
        }
    }

    let field: String
    let raw: String
    let value: Value?
    let verified: Bool
}

/// The mail thread or text conversation a document belongs to (`CoreApiMailThread`).
struct DocumentThread: Decodable, Equatable, Sendable {
    struct Party: Decodable, Equatable, Sendable {
        let name: String?
        let address: String?
    }

    struct Attachment: Decodable, Equatable, Sendable {
        let documentId: String?
        let name: String
    }

    struct Message: Decodable, Equatable, Sendable {
        let documentId: String
        let fromOwner: Bool
        let sender: Party
        let to: [Party]
        let cc: [Party]
        let date: String?
        let attachments: [Attachment]
        let signals: [MailWarning]
    }

    let messages: [Message]
}

/// One sign of phishing core stored for a message (`CoreApiMailSignal`). `detail` is text from the
/// message and is only ever shown as plain text.
struct MailWarning: Decodable, Equatable, Sendable {
    let kind: String
    let detail: String?
}

/// One stored bank transaction (`CoreApiTransactionList`). Negative is money out.
struct BankTransaction: Decodable, Equatable, Identifiable, Sendable {
    struct Named: Decodable, Equatable, Identifiable, Sendable {
        let id: String
        let name: String
    }

    struct Obligation: Decodable, Equatable, Sendable {
        let id: Int
        let action: String
    }

    let id: String
    let postedAt: String
    let description: String
    let amountCents: Int
    let currency: String
    let account: Named
    let entity: Named
    let linkedObligation: Obligation?
}

/// One account of the bank connection (`CoreApiSimpleFinAccount`).
struct BankAccount: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let name: String
    let currency: String
    let balanceCents: Int?
    let balanceAt: String?
    /// Whose account it is. Nil: not chosen yet, and its transactions are then not kept.
    let entityId: String?
    let backfillPending: Bool
}

/// One stored chat (`CoreApiConversationList`).
struct PastChat: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let lastActivityAt: String
    let title: String?
    /// The collection it is about was put away, so it can be read but not continued.
    let archived: Bool
    let documentCount: Int?
}

/// The routes behind documents, money and past chats. All of them only read.
extension CoreClient {
    func documents(query: String, entity: String?, offset: Int, limit: Int) async throws -> ListPage<DocumentSummary> {
        struct List: Decodable {
            let documents: [DocumentSummary]
            let nextOffset: Int?
        }
        var path = "/api/core/documents?limit=\(limit)&offset=\(offset)"
        if !query.isEmpty { path += "&q=\(Self.encode(query))" }
        if let entity { path += "&entity=\(Self.encode(entity))" }
        let list: List = try await api.get(path)
        return ListPage(items: list.documents, nextOffset: list.nextOffset)
    }

    /// Nil: core has no document with this id.
    func document(id: String) async throws -> StoredDocument? {
        do {
            return try await api.get("/api/core/documents/\(Self.encode(id))", as: StoredDocument.self)
        } catch APIError.http(let status, _) where status == 404 {
            return nil
        }
    }

    /// The thread the message `document` belongs to. Nil: it is no message that is still there.
    func thread(of document: String) async throws -> DocumentThread? {
        do {
            return try await api.get("/api/core/mail/thread?doc=\(Self.encode(document))", as: DocumentThread.self)
        } catch APIError.http(let status, _) where status == 404 {
            return nil
        }
    }

    func mailWarnings(of document: String) async throws -> [MailWarning] {
        struct Answer: Decodable { let signals: [MailWarning] }
        let answer: Answer = try await api.get("/api/core/mail/\(Self.encode(document))/signals")
        return answer.signals
    }

    /// A page of transactions, newest first, with every account that has any.
    func transactions(account: String?, offset: Int, limit: Int) async throws
        -> (page: ListPage<BankTransaction>, accounts: [BankTransaction.Named]) {
        struct List: Decodable {
            let transactions: [BankTransaction]
            let accounts: [BankTransaction.Named]
            let nextOffset: Int?
        }
        var path = "/api/core/transactions?limit=\(limit)&offset=\(offset)"
        if let account { path += "&account=\(Self.encode(account))" }
        let list: List = try await api.get(path)
        return (ListPage(items: list.transactions, nextOffset: list.nextOffset), list.accounts)
    }

    /// The accounts of the bank connection, or nil when no bank is connected: core then does not
    /// serve the route.
    func bankAccounts() async throws -> [BankAccount]? {
        struct List: Decodable { let accounts: [BankAccount] }
        do {
            return try await api.get("/api/core/connectors/simplefin/accounts", as: List.self).accounts
        } catch APIError.http(let status, _) where status == 404 {
            return nil
        }
    }

    /// Stored chats, most recently used first (at most 100 a page).
    func pastChats(offset: Int, limit: Int) async throws -> ListPage<PastChat> {
        struct List: Decodable {
            let conversations: [PastChat]
            let nextOffset: Int?
        }
        let list: List = try await api.get("/api/core/conversations?limit=\(limit)&offset=\(offset)")
        return ListPage(items: list.conversations, nextOffset: list.nextOffset)
    }
}
