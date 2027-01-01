import Foundation

/// What came of asking the Mac for something that needs no approval of its own.
enum ActAnswer: Equatable, Sendable {
    case taken
    /// Nothing was sent, or nothing came of it.
    case stopped(String)
    /// The Mac turned it down, in its words.
    case refused(String)
    /// It was sent and no clear answer came back, so it may or may not have happened.
    case unclear

    /// What to tell the owner. Nil when the Mac took it.
    var problem: String? {
        switch self {
        case .taken: nil
        case .stopped(let text): text
        case .refused(let reason): "Not done: \(reason.hasSuffix(".") ? reason : "\(reason).")"
        case .unclear: ControlProblem.unconfirmed.message
        }
    }
}

/// The gate's reason for turning something down (`GateApiError`).
private struct GateRefusal: Decodable {
    private struct Wrapped: Decodable { let error: GateRefusal }

    let code: String
    let message: String?

    static func read(_ body: Data) -> GateRefusal? {
        let decoder = JSONDecoder()
        return (try? decoder.decode(GateRefusal.self, from: body)) ?? (try? decoder.decode(Wrapped.self, from: body))?.error
    }
}

/// The small things the setup, the update card and the health card ask of the Mac: a step written
/// down, a repair, a setting eido writes itself, a part started again. Each is sent once.
@MainActor
struct GateActs {
    /// One setting with the value it gets (`SetupSettingsRequest`).
    struct Setting: Encodable, Equatable, Sendable {
        let key: String
        let value: String
    }

    enum StepRecord: String, Encodable, Sendable { case done, skipped }
    enum PartVerb: String, CaseIterable, Sendable { case start, restart, stop }

    let api: APIClient
    let signer: OwnerSigner
    let refused: @MainActor () async -> Bool

    init(api: APIClient, signer: OwnerSigner, refused: @escaping @MainActor () async -> Bool) {
        self.api = api
        self.signer = signer
        self.refused = refused
    }

    init(_ session: Session) { self.init(api: session.gate.api, signer: session.signer, refused: session.refused) }

    /// Writes down on the Mac that a step was done, or left for later.
    func record(_ at: StepAt, _ state: StepRecord) async -> ActAnswer {
        struct Body: Encodable {
            let step: String
            let version: Int
            let state: StepRecord
        }
        return await send("/api/gate/setup/records", Body(step: at.key, version: at.step.version, state: state))
    }

    /// Something eido can put right by itself, safe to run twice. The gate wants a Face ID match from
    /// the last five minutes, since it starts parts of eido again.
    func repair(_ name: String, reason: String) async -> ActAnswer {
        await send("/api/gate/setup/repairs", ["repair": name], elevating: reason)
    }

    /// Settings eido writes itself, behind Face ID in the same way.
    func save(_ settings: [Setting], reason: String) async -> ActAnswer {
        await send("/api/gate/setup/settings", ["set": settings], elevating: reason)
    }

    /// Starts, stops or restarts a part of eido. The gate wants Face ID in the same way to start or
    /// restart one, and not to stop it.
    func ask(_ verb: PartVerb, of part: String, reason: String) async -> ActAnswer {
        await send("/api/gate/admin/stack/\(verb.rawValue)", ["names": [part]], elevating: reason)
    }

    /// Asks for a look at once. `isLooking` is false when the Mac looked less than a minute ago and
    /// answers with what it found then.
    func lookForUpdate() async -> (answer: ActAnswer, isLooking: Bool) {
        struct Standing: Decodable { let looking: Bool }
        let (answer, body) = await exchange("/api/gate/update/look", NoFields())
        let standing = try? JSONDecoder().decode(Standing.self, from: body)
        return (answer, standing?.looking ?? true)
    }

    /// Offers the version eido went back from once more. Installing it is signed like any other.
    func offerUpdateAgain() async -> ActAnswer { await send("/api/gate/update/again", NoFields()) }

    /// The owner has read how the last update ended.
    func updateSeen() async -> ActAnswer { await send("/api/gate/update/seen", NoFields()) }

    /// Sends `body` once. Where the gate wants a fresh Face ID match first, it has changed nothing
    /// yet, so the same request goes again after one.
    private func send(_ path: String, _ body: some Encodable, elevating reason: String? = nil) async -> ActAnswer {
        await exchange(path, body, elevating: reason).answer
    }

    private func exchange(
        _ path: String, _ body: some Encodable, elevating reason: String? = nil
    ) async -> (answer: ActAnswer, body: Data) {
        do {
            let sent = try JSONEncoder().encode(body)
            var answer = try await api.exchange(.post, path, body: sent, timeout: 30)
            if let reason, answer.status == 403, GateRefusal.read(answer.body)?.code == "step_up_required" {
                try await stepUp(reason)
                answer = try await api.exchange(.post, path, body: sent, timeout: 30)
            }
            return (await read(answer.status, answer.body), answer.body)
        } catch let problem as ControlProblem {
            if problem == .sessionEnded { _ = await refused() }
            return (.stopped(problem.message), Data())
        } catch {
            return (.unclear, Data())
        }
    }

    /// Face ID over the gate's own challenge. It is signed as a sign-in, which approves nothing.
    private func stepUp(_ reason: String) async throws {
        struct Proof: Encodable { let assertion: DeviceAssertion }
        do {
            let options: GateChallenge = try await api.post("/api/gate/auth/step-up/options", body: NoFields())
            let assertion = try await signer.sign(challenge: options.challenge, reason: reason, as: .login)
            let _: GateSession = try await api.post("/api/gate/auth/step-up", body: Proof(assertion: assertion))
        } catch {
            throw ControlProblem(error)
        }
    }

    private func read(_ status: Int, _ body: Data) async -> ActAnswer {
        if (200..<300).contains(status) { return .taken }
        if status == 401 {
            _ = await refused()
            return .stopped(ControlProblem.sessionEnded.message)
        }
        let refusal = GateRefusal.read(body)
        // These say that nothing was started. Any other 5xx may come from a server that failed halfway.
        let isRefusal = (400..<500).contains(status) || refusal?.code == "busy" || refusal?.code == "unsupported_platform"
            || (status == 503 && refusal?.code == "unavailable")
        guard isRefusal else { return .unclear }
        return .refused(refusal?.message ?? "your Mac turned it down")
    }
}
