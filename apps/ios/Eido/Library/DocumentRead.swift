import Foundation
import Observation

/// What reading one document gives.
enum DocumentRead: Equatable, Sendable {
    /// Core has no document with this id any more.
    case gone
    case found(DocumentPage)

    /// A message also brings its sender and signs of phishing. Without them it is still shown, and
    /// says that the check is missing: a missing check must never look like a clean one.
    static func read(_ id: String, core: CoreClient) async throws -> DocumentRead {
        guard !id.isEmpty, let document = try await core.document(id: id) else { return .gone }
        let mime = document.document.mime
        guard DocumentText.isMessage(mime) else {
            return .found(DocumentPage(document: document, message: nil, warnings: []))
        }
        let thread: DocumentThread? = try await unlessFailed { try await core.thread(of: id) } ?? nil
        if let message = thread?.messages.first(where: { $0.documentId == id }) {
            return .found(DocumentPage(document: document, message: message, warnings: message.signals))
        }
        // A thread sends its newest messages only, so an older one is checked by itself.
        var warnings: [MailWarning]? = []
        if DocumentText.isMail(mime) {
            warnings = try await unlessFailed { try await core.mailWarnings(of: id) }
        }
        return .found(DocumentPage(document: document, message: nil, warnings: warnings))
    }

    /// Nil when the read failed. An ended session and a cancelled read still end the whole read.
    private static func unlessFailed<Value: Sendable>(_ read: () async throws -> Value) async throws -> Value? {
        do {
            return try await read()
        } catch {
            if error is CancellationError || LoadProblem(error) == .refused { throw error }
            return nil
        }
    }
}

struct DocumentPage: Equatable, Sendable {
    let document: StoredDocument
    /// Who sent it, to whom and with which files. Nil for a file, or when it could not be read.
    let message: DocumentThread.Message?
    /// Nil: the message could not be checked.
    let warnings: [MailWarning]?
}

/// Where a file on the Mac is: the allowed folder's id and the path in it.
struct FileLocation: Equatable, Sendable {
    let root: String
    let path: String

    /// Nil for a document that is no file on the Mac.
    init?(source: String, sourceRef: String) {
        guard source == "local-folder" || source == "files" else { return nil }
        let parts: [String]
        if let pair = try? JSONDecoder().decode([String].self, from: Data(sourceRef.utf8)) {
            parts = pair
        } else {
            parts = sourceRef.split(separator: "/", maxSplits: 1).map(String.init)
        }
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else { return nil }
        root = parts[0]
        path = parts[1]
    }

    /// The proposal that already waits to move this file, if there is one.
    func waiting(in items: [WaitingItem]) -> String? {
        items.first { item in
            item.kind == "file.delete"
                && (item.subtitle == path || item.subtitle == "\(root)/\(path)"
                    || item.title == "Move to Eido Trash: \(path)")
        }?.id
    }
}

/// Asks to move one file to the Trash. It only proposes: the owner approves it as a step of its own.
@MainActor
@Observable
final class TrashRequest {
    enum State: Equatable {
        case ready, asking
        case waiting(String)
        /// The owner approved or turned down the proposal with this id.
        case answered(String)
        case done
        /// It was turned away, so nothing is proposed.
        case refused
        /// No answer came back, so it may or may not be proposed.
        case unknown
    }

    private(set) var state: State = .ready

    func ask(_ file: FileLocation, core: CoreClient, onRefused: @MainActor () async -> Bool) async {
        guard state == .ready || state == .refused else { return }
        state = .asking
        let intent: JSONValue = [
            "kind": "file.delete", "args": ["root": .string(file.root), "path": .string(file.path)],
        ]
        do {
            let result = try await core.propose(intent)
            switch result.tier {
            case .approval: state = .waiting(result.id)
            case .auto: state = .done
            case .forbidden: state = .refused
            }
        } catch APIError.http(let status, _) where status < 500 {
            state = .refused
            if status == 401 || status == 403 { _ = await onRefused() }
        } catch {
            state = .unknown
        }
    }

    /// The list of what waits was read again. A proposal that has left it was answered.
    func waitingChanged(from old: [String], to new: [String]) {
        guard case .waiting(let intent) = state, old.contains(intent), !new.contains(intent) else { return }
        state = .answered(intent)
    }
}
