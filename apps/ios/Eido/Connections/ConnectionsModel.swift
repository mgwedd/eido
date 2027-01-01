import Foundation
import Observation

/// The connections card's data and the changes it makes. Everything it holds came from the Mac and
/// goes when the session ends.
@MainActor
@Observable
final class ConnectionsModel {
    struct Snapshot: Equatable, Sendable {
        let settings: ConnectorSettings
        /// Empty when core did not say, so nothing is claimed about the last sync.
        let syncs: [SyncOutcome]
        /// The day's budget of bank reads. Nil when core did not say.
        let bank: ConnectorHealth.Row?
        /// The gate's own time of the answer.
        let now: Date
        let map: ConnectionMap
    }

    struct Notice: Equatable {
        let text: String
        let isProblem: Bool
        /// Set while Google's page is open for this connection: the note goes once it is signed in.
        var waitsFor: String?
    }

    enum Work: Equatable { case preparing, allowing, connecting, signingIn, syncing, choosing }

    let loader: Loader<Snapshot>
    private(set) var work: Work?
    private(set) var notice: Notice?
    /// The change open for reading, checked on this iPhone.
    private(set) var review: ConnectionReview?
    /// What the owner tapped, or what the card was opened with.
    private(set) var chosen: String?
    /// The businesses to choose from when a connection's accounts belong to none.
    private(set) var businesses: [Business]?

    private let session: Session
    var isDemo: Bool { session.isDemo }
    private var control: ControlApproval { ControlApproval(session) }

    init(session: Session, connector: String?) {
        self.session = session
        chosen = connector
        let gate = session.gate, core = session.core
        loader = session.loader { try await Self.read(gate: gate, core: core) }
    }

    /// The gate's answer is the card. What core adds is left out when core does not answer.
    private static func read(gate: GateClient, core: CoreClient) async throws -> Snapshot {
        async let syncs: SyncList? = try? core.api.get("/api/core/connectors/sync-status")
        async let health: ConnectorHealth? = try? core.api.get("/api/core/connectors/health")
        let settings: ConnectorSettings = try await gate.api.get("/api/gate/connector-settings")
        let now = settings.asOf.flatMap(ISODate.parse) ?? Date()
        return Snapshot(
            settings: settings, syncs: await syncs?.connectors ?? [], bank: await health?.row("simplefin"), now: now,
            map: ConnectionMap(settings, now: now))
    }

    private struct SyncList: Decodable, Sendable { let connectors: [SyncOutcome] }

    // MARK: What is selected

    /// The chosen node, or the first that needs something.
    func node(in snapshot: Snapshot) -> ConnectionNode? { snapshot.map.node(chosen) ?? snapshot.map.nodes.first }

    /// A connection that is not connected, when the owner chose one.
    func unconnected(in snapshot: Snapshot) -> KnownConnector? { snapshot.map.unconnected.first { $0.id == chosen } }

    func choose(_ id: String) {
        guard work == nil else { return }
        if id != chosen { notice = nil }
        chosen = id
        review = nil
    }

    /// What to say about the last thing that was done.
    func note(in snapshot: Snapshot) -> Notice? {
        if let waiting = notice?.waitsFor {
            guard case .google? = ConnectionStep.of(waiting, in: snapshot.settings, now: snapshot.now) else { return nil }
        }
        return notice
    }

    // MARK: What changed

    /// Reads the new rules, so what is shown is what would be signed. Changes nothing.
    func openReview(_ connector: Connector) async {
        choose(connector.name)
        await run(.preparing) { model in
            do {
                model.review = try await model.control.review(connector)
            } catch ControlProblem.refused("stale") {
                await model.loader.refresh()
                throw Said(text: "The change is not the one listed here any more, so nothing was allowed. Review it as it is now.")
            } catch let problem as ControlProblem {
                throw Self.reviewFailure(problem, of: connector)
            }
        }
    }

    func closeReview() {
        guard work == nil else { return }
        review = nil
    }

    func allow() async {
        guard let review else { return }
        let name = KnownConnector.of(review.connector).name
        await run(.allowing) { model in
            defer { model.review = nil }
            try await model.control.allow(review)
            model.notice = Notice(
                text: review.isPaused ? "\(name) is on again." : "\(name) has its new set-up.", isProblem: false)
        }
    }

    // MARK: Connecting

    /// Things and Apple Calendar: one approval turns the connection on, and the Mac checks it.
    func connect(_ id: String) async {
        choose(id)
        let path = "/api/gate/admin/connectors/\(CoreClient.encode(id))/connect"
        let name = KnownConnector.of(id).name
        await run(.connecting) { model in
            let control = try await model.control.prepare("\(path)/prepare", expected: ExpectedControl(
                target: "connector_enable:\(id)", payload: ["action": "connector.enable", "connector": .string(id)]))
            do {
                // The Mac checks the connection before it answers, which can take a while.
                let health: ConnectorHealth = try await model.control.submit(
                    control, to: path, reason: "Connect \(name)", timeout: 90, body: { SignedControlBody(approval: $0) })
                guard let row = health.row(id) else { throw ControlProblem.unconfirmed }
                model.notice = row.health == "healthy"
                    ? Notice(text: "\(name) is connected.", isProblem: false)
                    : Notice(text: "\(name) did not answer. \(ConnectorProblem.why(id, code: row.lastError))", isProblem: true)
            } catch ControlProblem.refused(let code) {
                throw Said(text: code == "forbidden"
                    ? "\(name) changed, so it stays off until you review the change."
                    : "Your Mac could not check \(name). Nothing was changed.")
            }
        }
    }

    /// Google's address for this sign-in, or nil when it could not be started. The Mac finishes the
    /// sign-in itself when Google sends the browser back to it.
    func signIn(_ target: GoogleSignIn) async -> URL? {
        choose(target.connector)
        let page: URL? = await run(.signingIn) { model -> URL in
            let started: URL
            do {
                started = try await model.startGoogle(target)
            } catch ControlProblem.refused(let code) {
                throw Said(text: code == "unavailable" ? ConnectionStep.googleNotSetUp : ControlProblem.refused(code).message)
            }
            model.notice = model.isDemo
                ? Notice(text: "Signed in. The demo skips Google's page.", isProblem: false)
                : Notice(
                    text: "Finish on Google's page in your browser, then come back here.", isProblem: false,
                    waitsFor: target.connector)
            return started
        }
        return isDemo ? nil : page
    }

    private func startGoogle(_ target: GoogleSignIn) async throws -> URL {
        let expected = ExpectedControl(target: "connector_oauth:\(target.rawValue)", allows: { payload in
            // The client id is the Mac's own and not known here, so any will do; nothing else may differ.
            guard let id = payload["clientId"]?.string, !id.isEmpty else { return false }
            return payload == [
                "action": "connector.oauth.start", "client": .string(target.client), "clientId": .string(id),
                "connector": .string(target.connector),
            ]
        })
        let prepared: GooglePrepared
        do {
            prepared = try await session.gate.api.post(
                "/api/gate/admin/connectors/google/prepare", body: GoogleTarget(target: target.rawValue), timeout: 30)
        } catch {
            throw ControlProblem(error)
        }
        let checked = try CheckedControl(prepared.approval, expected: expected)
        guard prepared.clientSecretStored else {
            throw Said(text: "Your Mac needs Google's client secret first. Sign in to \(target.title) once in eido on your Mac.")
        }
        let started: GoogleStarted = try await control.submit(
            checked, to: "/api/gate/admin/connectors/google/start", reason: "Sign in to \(target.title)",
            body: { GoogleStart(approval: $0, target: target.rawValue) })
        guard let page = Self.googlePage(started.authorizationUrl) else {
            throw Said(text: "Your Mac sent an address that is not Google's, so it was not opened.")
        }
        return page
    }

    /// The address, only when it is a page of Google's own sign-in.
    static func googlePage(_ address: String) -> URL? {
        guard address.hasPrefix("https://accounts.google.com/"), let url = URL(string: address),
              url.scheme == "https", url.host() == "accounts.google.com", url.user() == nil else { return nil }
        return url
    }

    // MARK: The bank's reads

    /// One read of the bank, which counts against the day's budget.
    func syncBank() async {
        choose("simplefin")
        await run(.syncing) { model in
            let answer: (status: Int, body: Data)
            do {
                answer = try await model.session.core.api.exchange(
                    .post, "/api/core/connectors/simplefin/sync", body: Data("{}".utf8), timeout: 90)
            } catch let error where APIError.isUnclear(error) {
                throw Said(text: BankSync.unknown)
            }
            let result = try? JSONDecoder().decode(BankSync.self, from: answer.body)
            model.notice = BankSync.notice(status: answer.status, result)
        }
    }

    // MARK: Whose accounts they are

    func readBusinesses() async {
        let list: BusinessList? = try? await session.core.api.get("/api/core/entities")
        if let list { businesses = list.entities }
    }

    /// The business every account without one belongs to, from the next sync on.
    func setDefault(_ business: Business) async {
        await run(.choosing) { model in
            let saved: DefaultBusiness
            do {
                saved = try await model.session.core.api.change(
                    .put, "/api/core/default-entity", body: DefaultBusiness(entityId: business.id))
            } catch {
                throw Said(text: YouText.notSaved(error))
            }
            guard saved.entityId == business.id else { throw Said(text: YouText.notSaved(APIError.invalidResponse)) }
            model.notice = Notice(text: "Saved. It applies from the next sync.", isProblem: false)
        }
    }

    // MARK: Running one change at a time

    /// A failure in words of its own.
    private struct Said: Error { let text: String }

    /// The change's own answer, or nil when it did not happen; `notice` then says why.
    @discardableResult
    private func run<Value>(
        _ kind: Work, _ change: @MainActor (ConnectionsModel) async throws -> Value
    ) async -> Value? {
        guard work == nil else { return nil }
        work = kind
        notice = nil
        var value: Value?
        var ended: ControlProblem?
        do {
            value = try await change(self)
        } catch let said as Said {
            notice = Notice(text: said.text, isProblem: true)
        } catch {
            let problem = ControlProblem(error)
            ended = problem
            // Turning Face ID away is the owner's own choice, not a failure.
            notice = Notice(text: problem.message, isProblem: problem != .cancelled)
        }
        work = nil
        if let ended { await session.check(after: ended) }
        if kind != .preparing { session.changed() }
        return value
    }

    private static func reviewFailure(_ problem: ControlProblem, of connector: Connector) -> any Error {
        let name = KnownConnector.of(connector.name).name
        let stays = connector.enabled ? "It keeps working as it is." : "It stays paused."
        return switch problem {
        case .different:
            Said(text: "What your Mac prepared is not the change shown here, so it can't be allowed. \(stays)")
        case .refused("not_found"), .refused("unavailable"), .refused("invalid_request"):
            Said(text: "The new rules for \(name) are not on your Mac yet, so there is nothing to allow. \(stays) An eido update may bring them.")
        default: problem
        }
    }
}

private struct GoogleTarget: Encodable, Sendable { let target: String }

private struct GooglePrepared: Decodable, Sendable {
    let approval: PreparedControl
    let clientSecretStored: Bool
}

private struct GoogleStart: Encodable, Sendable {
    let approval: ControlSignature
    let target: String
}

private struct GoogleStarted: Decodable, Sendable { let authorizationUrl: String }

/// `CoreApiSimpleFinSync`.
struct BankSync: Decodable, Equatable, Sendable {
    let status: String
    let reason: String?
    let nextSyncAt: String?

    static let unknown = "No answer came back, so it is not known whether the bank was read."

    /// 200 must say synced, and 409 refused with a reason. Any other 4xx failed; what is left may have
    /// read the bank all the same.
    static func notice(status: Int, _ result: BankSync?) -> ConnectionsModel.Notice {
        let next = result?.nextSyncAt.flatMap(ISODate.parse)?.formatted(date: .omitted, time: .shortened)
        switch (status, result?.status, result?.reason) {
        case (200, "synced", _):
            return .init(text: next.map { "Synced. The next sync is at \($0)." } ?? "Synced.", isProblem: false)
        case (409, "refused", "daily_limit"):
            return .init(
                text: next.map { "Today's reads are used up. It reads again at \($0)." } ?? "Today's reads are used up.",
                isProblem: true)
        case (409, "refused", "connector_unavailable"):
            return .init(text: "The bank connection is paused or failing. Nothing was synced.", isProblem: true)
        case (409, "refused", "sync_failed"):
            return .init(text: "The sync failed. Nothing was synced.", isProblem: true)
        case (400..<500, _, _):
            return .init(text: "eido could not sync the bank.", isProblem: true)
        default:
            return .init(text: unknown, isProblem: true)
        }
    }

    /// "Next sync 6:00 AM, 3 of 24 reads today". No next sync is named once the budget is spent.
    static func line(_ health: ConnectorHealth.Row) -> String {
        var parts: [String] = []
        if !isSpent(health), let next = health.nextSyncAt.flatMap(ISODate.parse) {
            parts.append("Next sync \(next.formatted(date: .omitted, time: .shortened))")
        }
        if let used = health.requestsToday, let limit = health.requestLimit { parts.append("\(used) of \(limit) reads today") }
        return parts.joined(separator: ", ")
    }

    static func isSpent(_ health: ConnectorHealth.Row) -> Bool {
        guard let used = health.requestsToday, let limit = health.requestLimit else { return false }
        return used >= limit
    }
}
