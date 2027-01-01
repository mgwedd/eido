import Foundation
import Observation

/// What the owner told eido about how they like things (`CoreApiMemory`, ADR 0027). Kept in memory
/// only.
struct Memory: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let text: String
    let savedAt: String
    let changedAt: String?
    let suggestsRule: Bool

    /// "Saved Dec 24", or "Changed Dec 24" once the words were changed. Another year is named.
    func dateLine(now: Date) -> String {
        let word = changedAt == nil ? "Saved" : "Changed"
        guard let date = ISODate.parse(changedAt ?? savedAt) else { return word }
        let calendar = Calendar.current
        var style = Date.FormatStyle(locale: Locale(identifier: "en_US")).month(.abbreviated).day()
        if calendar.component(.year, from: date) != calendar.component(.year, from: now) { style = style.year() }
        return "\(word) \(date.formatted(style))"
    }
}

/// `CoreApiMemoryList`.
struct MemoryList: Decodable, Equatable, Sendable {
    let memories: [Memory]
    let most: Int
}

/// Schema `ask-remembered`: a memory one turn saved. `before` is what it said until then.
struct AskRemembered: Decodable, Equatable, Sendable {
    let id: String
    let text: String
    let before: String?
    let suggestsRule: Bool
}

@MainActor
@Observable
final class MemoriesModel {
    /// The most characters a memory has.
    static let maxLength = 300

    let loader: Loader<MemoryList>
    private(set) var isSaving = false
    private(set) var failure: String?
    /// Deleted on this card, newest first, each with the words that put it back.
    private(set) var deleted: [Memory] = []

    private let session: Session

    private nonisolated static let path = "/api/core/memories"

    init(session: Session) {
        self.session = session
        let api = session.core.api
        loader = session.loader { try await api.get(Self.path) }
    }

    /// True when the words were kept.
    func add(_ text: String) async -> Bool {
        await write(doing: .add) { api in
            let _: Memory = try await api.change(.post, Self.path, body: ["text": Self.kept(text)])
        }
    }

    func change(_ memory: Memory, to text: String) async -> Bool {
        await write(doing: .change) { api in
            let _: Memory = try await api.change(
                .patch, Self.url(memory), body: ["text": Self.kept(text), "was": memory.text])
        }
    }

    func delete(_ memory: Memory) async {
        let done = await write(doing: .delete) { api in
            let answer = try await api.exchange(
                .delete, Self.url(memory), body: try JSONEncoder().encode(["was": memory.text]))
            guard (200..<300).contains(answer.status) else { throw SettingsRefusal(status: answer.status, code: nil) }
        }
        if done { deleted.insert(memory, at: 0) }
    }

    /// Adds the words of a deleted memory again.
    func restore(_ memory: Memory) async {
        if await add(memory.text) { deleted.removeAll { $0.id == memory.id } }
    }

    private enum Doing { case add, change, delete }

    private func write(doing: Doing, _ step: @MainActor (APIClient) async throws -> Void) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        failure = nil
        defer { isSaving = false }
        do {
            try await step(session.core.api)
            await loader.refresh()
            return true
        } catch {
            if case let refusal as SettingsRefusal = error, refusal.status == 401 || refusal.status == 403 {
                _ = await session.refused()
            }
            failure = Self.words(for: error, adding: doing == .add, most: loader.value?.most)
            await loader.refresh()
            return false
        }
    }

    private nonisolated static func words(for error: any Error, adding: Bool, most: Int?) -> String {
        guard let refusal = error as? SettingsRefusal, (400..<500).contains(refusal.status) else {
            return "No clear answer from your Mac. Look at the list before you try again."
        }
        switch refusal.status {
        case 409 where adding: return most.map { "eido keeps \($0) at most. Delete one to make room." }
            ?? "There is no room for more. Delete one first."
        case 409: return "It changed since, so nothing was done. This is how it is now."
        case 404: return "Already deleted."
        case 422: return refusal.fields.first { $0.field == "text" }?.message ?? "eido can\u{2019}t keep these words."
        default: return "Not saved. Try again."
        }
    }

    private nonisolated static func url(_ memory: Memory) -> String {
        "\(path)/\(CoreClient.encode(memory.id))"
    }

    private nonisolated static func kept(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
