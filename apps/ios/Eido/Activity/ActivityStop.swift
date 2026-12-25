import Foundation
import Observation

/// Stops a party from changing the owner's to-dos. It only takes access away, which needs no Face ID.
/// What the party reads stays as it is, and the gate refuses rules that would open anything.
@MainActor
@Observable
final class ActivityStop {
    enum State: Equatable {
        /// It may still change to-dos, as far as is known.
        case open
        case stopping
        case stopped
    }

    let party: String
    private(set) var state: State = .open
    private(set) var problem: String?

    private let gate: GateClient
    private let refused: @MainActor () async -> Bool
    private let changed: @MainActor () -> Void

    init(
        party: String, gate: GateClient, changed: @escaping @MainActor () -> Void,
        refused: @escaping @MainActor () async -> Bool
    ) {
        self.party = party
        self.gate = gate
        self.changed = changed
        self.refused = refused
    }

    /// Whether it was stopped before. When that can't be read, Stop stays on offer and finds out.
    func look() async {
        guard state == .open, let access = try? await gate.access() else { return }
        do {
            let isStopped = try AccessRules.stoppingTodos(access, party: party) == nil
            if isStopped, state == .open { state = .stopped }
        } catch {}
    }

    func stop() async {
        guard state == .open else { return }
        state = .stopping
        problem = nil
        do {
            try await close()
            state = .stopped
            changed()
        } catch {
            state = .open
            problem = await words(error)
        }
    }

    /// Rules that changed on the way are read and closed once more, since closing opens nothing.
    /// When no clear answer came, the rules now in force say what became of it.
    private func close(isLastTry: Bool = false) async throws {
        guard let closing = try AccessRules.stoppingTodos(try await gate.access(), party: party) else { return }
        do {
            try await gate.closeAccess(closing)
        } catch {
            if case APIError.http(409, "stale") = error, !isLastTry {
                try await close(isLastTry: true)
                return
            }
            guard APIError.isUnclear(error) else { throw error }
            guard let access = try? await gate.access() else { throw Unknown() }
            guard try AccessRules.stoppingTodos(access, party: party) == nil else { throw error }
        }
    }

    private struct Unknown: Error {}

    private func words(_ error: any Error) async -> String {
        let name = ActivityRunWords.party(party)
        if error is Unknown { return "No answer came back, so it is not known whether \(name) was stopped. Try again." }
        if LoadProblem(error) == .refused {
            _ = await refused()
            return "Eido turned this down. \(name) was not stopped."
        }
        return LoadProblem(error) == .offline
            ? "Can't reach your Mac. \(name) was not stopped." : "\(name) was not stopped. Try again."
    }
}

/// The access rules (`GateAccessView`), changed as they came, so that nothing this version does not
/// know is lost on the way back.
enum AccessRules {
    /// The rules, and the hash of those they take the place of (`GateAccessValue`).
    struct Closing: Encodable, Equatable, Sendable {
        let rules: JSONValue
        let replaces: String
    }

    private static let todos = "area:todos"

    /// The rules in which `party` changes no to-dos. Nil when they say so already.
    ///
    /// Only the rule for to-dos and one about a single to-do can let a change through there: a topic, a
    /// person or a kind of sender only ever holds one back.
    static func stoppingTodos(_ view: JSONValue, party: String) throws -> Closing? {
        guard let isVerified = view["verified"]?.bool, let hash = view["hash"]?.string,
              var rules = view["rules"]?.members, var lines = rules["lines"]?.items
        else { throw APIError.invalidResponse }
        // Rules that failed their check let nothing run without asking.
        guard isVerified else { return nil }
        let before = rules
        for index in lines.indices {
            guard var line = lines[index].members, line["party"]?.string == party, let thing = line["thing"]?.string,
                  thing == todos || thing.hasPrefix("item:todos:") && (line["act"]?.number ?? 0) > 0
            else { continue }
            line["act"] = 0
            lines[index] = .object(line)
        }
        if !lines.contains(where: { $0["party"]?.string == party && $0["thing"]?.string == todos }) {
            lines.append(["party": .string(party), "thing": .string(todos), "act": 0])
        }
        rules["lines"] = .array(lines)
        // To-do changes that still ran from a setting made before there were rules end with it.
        if party != "eido", view["carried"]?.items?.isEmpty == false { rules["linesOnly"] = true }
        return rules == before ? nil : Closing(rules: .object(rules), replaces: hash)
    }

    /// The page of the web app with the rule about a party's to-dos.
    static func todosPage(party: String) -> String { "/?open=access&thing=\(todos)&party=\(CoreClient.encode(party))" }
}

extension GateClient {
    func access() async throws -> JSONValue { try await api.get("/api/gate/access") }

    func closeAccess(_ closing: AccessRules.Closing) async throws {
        let _: JSONValue = try await api.post("/api/gate/access/close", body: closing)
    }
}
