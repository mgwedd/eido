import Foundation
import Observation

/// The routines the gate holds (`GateRoutinesView`). Each routine is kept as it came, so a change to
/// one field sends every other one back untouched.
struct GateRoutines: Decodable, Equatable, Sendable {
    struct InForce: Decodable, Equatable, Identifiable, Sendable {
        let routine: JSONValue
        var id: String { RoutineSaving.id(of: routine) }
    }
    struct Suggestion: Decodable, Equatable, Sendable {
        let id: String
        let routine: JSONValue
        let filledIn: String?
    }
    struct Proposed: Decodable, Equatable, Sendable {
        let routineId: String
        let state: String
    }

    /// False when the Mac cannot check the list: nothing runs, and nothing is changed from here.
    let verified: Bool
    let hash: String
    let routines: [InForce]
    let suggested: [Suggestion]
    let proposals: [Proposed]

    /// How many of this routine's changes wait for the owner.
    func waiting(for id: String) -> Int {
        proposals.filter { $0.routineId == id && $0.state == "pending" }.count
    }
}

/// When each routine runs and how its last runs went (`CoreApiRoutines`).
struct CoreRoutines: Decodable, Equatable, Sendable {
    struct Routine: Decodable, Equatable, Sendable {
        let id: String
        let next: String?
        let ended: String?
        let history: [Run]
    }
    struct Run: Decodable, Equatable, Sendable {
        struct Step: Decodable, Equatable, Sendable {
            let outcome: String
            let why: String?
        }
        let at: String
        let steps: [Step]
    }

    let timezone: String
    let routines: [Routine]
}

/// `CoreApiRoutineDraft`: a routine made from the owner's sentence, and what it still asks.
struct RoutineDraft: Decodable, Equatable, Sendable {
    struct Need: Decodable, Equatable, Sendable { let what: String }
    let routine: JSONValue?
    let needs: [Need]?

    /// What to say again so that nothing is missing. Nil when nothing is.
    var missing: String? {
        guard let needs, !needs.isEmpty else { return nil }
        let words = needs.map(\.what).reduce(into: [String]()) { found, what in
            let said = switch what {
            case "to": "the address to send to"
            case "account": "the account to send from"
            case "when": "who or which day starts it"
            default: "when it ends"
            }
            if !found.contains(said) { found.append(said) }
        }
        return "Say it again with \(words.joined(separator: " and "))."
    }
}

enum RoutineSaving {
    static let gatePath = "/api/gate/routines"

    static func id(of routine: JSONValue) -> String { routine["id"]?.string ?? "" }

    /// The list with this routine in its place, or at the end when it is new.
    static func placing(_ routine: JSONValue, in list: [JSONValue]) -> [JSONValue] {
        list.contains { id(of: $0) == id(of: routine) }
            ? list.map { id(of: $0) == id(of: routine) ? routine : $0 }
            : list + [routine]
    }

    static func switched(_ routine: JSONValue, on: Bool) -> JSONValue {
        var members = routine.members ?? [:]
        members["on"] = .bool(on)
        return .object(members)
    }

    /// Puts `routines` in place of the list whose hash is `replaces`.
    static func save(_ routines: [JSONValue], replaces: String, api: APIClient) async throws -> GateRoutines {
        let body: JSONValue = ["routines": .array(routines), "replaces": .string(replaces)]
        return try await api.post("\(gatePath)/save", body: body)
    }
}

@MainActor
@Observable
final class RoutinesModel {
    let gate: Loader<GateRoutines>
    let core: Loader<CoreRoutines>
    private(set) var isSaving = false
    private(set) var failure: String?

    private let session: Session

    init(session: Session) {
        self.session = session
        let gateApi = session.gate.api
        let coreApi = session.core.api
        gate = session.loader { try await gateApi.get(RoutineSaving.gatePath) }
        core = session.loader { try await coreApi.get("/api/core/routines") }
    }

    func turn(_ routine: JSONValue, on: Bool) async {
        await change { RoutineSaving.placing(RoutineSaving.switched(routine, on: on), in: $0) }
    }

    func delete(_ id: String) async {
        await change { list in list.filter { RoutineSaving.id(of: $0) != id } }
    }

    /// The owner turns on what was suggested, as it was shown to them.
    func accept(_ suggestion: GateRoutines.Suggestion) async {
        await change { RoutineSaving.placing(RoutineSaving.switched(suggestion.routine, on: true), in: $0) }
    }

    func decline(_ id: String) async {
        await write { api in
            try await api.post("\(RoutineSaving.gatePath)/suggestions/decline", body: ["id": id])
        }
    }

    /// Saves the list on screen with this change. Refused by the gate when another is in force by now.
    private func change(_ edit: ([JSONValue]) -> [JSONValue]) async {
        guard let view = gate.value, view.verified else { return }
        let next = edit(view.routines.map(\.routine))
        await write { api in try await RoutineSaving.save(next, replaces: view.hash, api: api) }
    }

    private func write(_ step: @MainActor (APIClient) async throws -> GateRoutines) async {
        guard !isSaving else { return }
        isSaving = true
        failure = nil
        defer { isSaving = false }
        do {
            gate.set(try await step(session.gate.api))
            session.changed()
        } catch {
            if LoadProblem(error) == .refused { _ = await session.refused() }
            failure = Self.words(for: error)
            await gate.refresh()
        }
        await core.refresh()
    }

    nonisolated static func words(for error: any Error) -> String {
        if case APIError.http(409, _) = error {
            return "Your routines changed since, so nothing was saved. This is how they are now."
        }
        return APIError.isUnclear(error)
            ? "No clear answer from your Mac. Look at the list before you try again."
            : "Not saved. Nothing changed."
    }
}
