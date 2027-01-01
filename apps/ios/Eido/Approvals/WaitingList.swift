import Foundation
import Observation

/// One proposal waiting in the gate, as `GET /api/gate/approvals` lists it. It names what waits;
/// the payload to read and approve comes from preparing it.
struct WaitingItem: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let kind: String
    let origin: String
    let createdAt: String
    /// The proposal this one was edited from.
    let editedFrom: String?
    let title: String?
    let subtitle: String?
    let rationale: String?
    /// `gate` when a remote assistant proposed it.
    let rationaleFrom: String?
    let injection: InjectionFlag?
    /// The gate allows it to be approved together with others.
    let batchEligible: Bool?
    let thingsTodoId: String?
    /// When a proposed new event would be. Absent for any other kind.
    let event: Event?
    /// `tap`, or `passkey` when only Face ID approves it.
    var confirm: String? = nil
    /// The routine that proposed it.
    var routine: IntentRoutine? = nil

    struct Event: Decodable, Equatable, Sendable {
        let start: String
        let end: String
        let allDay: Bool
    }
}

/// Everything that waits for the owner, shared by the chat's shortcut, the day and the waiting card.
/// It lives in memory only and is gone when the session ends.
@MainActor
@Observable
final class WaitingList {
    private(set) var items: [WaitingItem] = []
    private(set) var hasLoaded = false
    private(set) var problem: LoadProblem?
    /// Those that lapsed lately and were not put up again, newest first.
    private(set) var lapsed: [LapsedItem] = []
    /// The one being proposed again.
    private(set) var proposing: String?
    private(set) var againProblem: String?
    /// The one that `againProblem` is about.
    private(set) var againFailed: String?
    /// What the events and reminders that were read are called, by proposal id.
    private(set) var readNames: [String: String] = [:]

    /// How many wait in all: more than are listed when the gate cut the list.
    var count: Int { max(total, items.count) }
    private var total = 0

    private let gate: GateClient
    private let sessionRefused: () async -> Void
    private var generation = 0

    init(gate: GateClient, sessionRefused: @escaping () async -> Void) {
        self.gate = gate
        self.sessionRefused = sessionRefused
    }

    /// Reads the list again: when the session opens, when the app comes to the front, when a push
    /// about an approval arrives, and after a decision. A Mac that can't be reached leaves the last
    /// list in place and says so.
    func refresh() async {
        generation += 1
        let current = generation
        do {
            let page = try await gate.waitingPage()
            guard current == generation else { return }
            items = page.intents
            total = page.total ?? 0
            lapsed = page.lapsed ?? []
            hasLoaded = true
            problem = nil
        } catch is CancellationError {
            return
        } catch {
            guard current == generation else { return }
            let found = LoadProblem(error)
            problem = found
            if found == .refused {
                items = []
                total = 0
                lapsed = []
                readNames = [:]
                hasLoaded = false
                await sessionRefused()
            }
        }
    }

    /// Keeps the name of one that was read, so the list can say it too. The gate's list names no
    /// invitation, and preparing each row to learn its name would replace the nonce of an open one.
    func remember(_ approval: CheckedApproval) {
        if let name = WaitingQueue.readName(approval) { readNames[approval.intentId] = name }
    }

    /// Asks the gate to put a lapsed proposal up again. The new one waits like any other, and its id is
    /// the answer. Nil when it did not work, and `againProblem` says why.
    func proposeAgain(_ id: String) async -> String? {
        guard proposing == nil else { return nil }
        proposing = id
        againProblem = nil
        againFailed = nil
        defer { proposing = nil }
        do {
            let made = try await gate.proposeAgain(id)
            await refresh()
            return made
        } catch is CancellationError {
            return nil
        } catch {
            againProblem = ApprovalLapse.againFailure(error)
            againFailed = id
            if case APIError.http(401, _) = error { await sessionRefused() }
            // It may be gone from the list for good.
            await refresh()
            return nil
        }
    }
}

/// The answer of `GET /api/gate/approvals`: the newest of what waits, and how many wait in all.
struct WaitingPage: Decodable, Sendable {
    let intents: [WaitingItem]
    let total: Int?
    /// Absent from a gate that does not send it.
    var lapsed: [LapsedItem]? = nil
}

extension GateClient {
    func waitingPage() async throws -> WaitingPage { try await api.get("/api/gate/approvals") }
    func waitingApprovals() async throws -> [WaitingItem] { try await waitingPage().intents }

    /// Puts a lapsed proposal up again and answers with the new one's id.
    func proposeAgain(_ id: String) async throws -> String {
        struct Made: Decodable { let intentId: String }
        let made: Made = try await api.post("/api/gate/approvals/\(CoreClient.encode(id))/again", body: [String: String]())
        return made.intentId
    }
}
