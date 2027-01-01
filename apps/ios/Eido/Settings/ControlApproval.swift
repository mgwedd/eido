import Foundation

/// A change to eido's own settings as the gate prepared it (`GateControlPrepared` and its kin):
/// the exact payload, its hash, a single-use nonce and the challenge the gate expects.
struct PreparedControl: Decodable, Equatable, Sendable {
    let id: String
    let purpose: String
    let target: String
    let payload: String
    let payloadHash: String
    let nonce: String
    let challenge: String
}

/// What the owner asked for, to hold the gate's prepared change against.
struct ExpectedControl: Sendable {
    let purpose: String
    let target: String
    /// The hash of the payload that was on screen, where the screen named one.
    let payloadHash: String?
    /// True for the payload that was asked for, and for no other.
    let allows: @Sendable (JSONValue) -> Bool

    init(
        purpose: String = "policy.set", target: String, payloadHash: String? = nil,
        allows: @escaping @Sendable (JSONValue) -> Bool
    ) {
        self.purpose = purpose
        self.target = target
        self.payloadHash = payloadHash
        self.allows = allows
    }

    /// A change whose payload is known in full before the gate prepares it.
    init(target: String, payload: JSONValue) {
        self.init(target: target, allows: { $0 == payload })
    }
}

/// A settings change this iPhone checked: the payload hashes to what the gate said, has one
/// reading, is the change that was asked for, and its challenge is the one this iPhone computes
/// over those values. `ControlApproval` signs only one of these, and signs its own challenge.
struct CheckedControl: Equatable, Sendable {
    let id: String
    let nonce: String
    let payloadHash: String
    let payload: JSONValue
    /// The payload exactly as the gate wrote it, for a route that takes it back.
    let payloadText: String
    let challenge: String

    /// Throws `ControlProblem.different` when the gate prepared anything else than `expected`.
    init(_ prepared: PreparedControl, expected: ExpectedControl) throws {
        let hash = ApprovalChallenge.hash(of: prepared.payload)
        let challenge = ApprovalChallenge.control(
            purpose: expected.purpose, target: expected.target, id: prepared.id, payloadHash: hash,
            nonce: prepared.nonce)
        guard hash == prepared.payloadHash, expected.payloadHash == nil || expected.payloadHash == hash,
              prepared.purpose == expected.purpose, prepared.target == expected.target,
              let payload = try? StrictJSON.parse(prepared.payload), expected.allows(payload),
              challenge == prepared.challenge
        else { throw ControlProblem.different }
        id = prepared.id
        nonce = prepared.nonce
        payloadHash = hash
        self.payload = payload
        payloadText = prepared.payload
        self.challenge = challenge
    }
}

/// The signed approval as every settings route takes it.
struct ControlSignature: Encodable, Equatable, Sendable {
    let id: String
    let nonce: String
    let assertion: DeviceAssertion
}

/// `{"approval": ...}`: the body of a signed change that carries nothing else.
struct SignedControlBody: Encodable, Sendable {
    let approval: ControlSignature
}

/// Every signed change to eido's own settings: the gate prepares it, this iPhone checks that it is
/// the change that was asked for, Face ID signs it, and it is sent. Nothing asks for Face ID before
/// the check passed.
@MainActor
struct ControlApproval {
    let api: APIClient
    let signer: OwnerSigner

    init(api: APIClient, signer: OwnerSigner) {
        self.api = api
        self.signer = signer
    }

    init(_ session: Session) { self.init(api: session.gate.api, signer: session.signer) }

    /// Changes nothing. Preparing the same change again makes the earlier one unusable.
    func prepare(_ path: String, expected: ExpectedControl) async throws -> CheckedControl {
        try await prepare(path, body: NoFields(), expected: expected)
    }

    func prepare<Body: Encodable & Sendable>(
        _ path: String, body: Body, expected: ExpectedControl
    ) async throws -> CheckedControl {
        do {
            let prepared: PreparedControl = try await api.post(path, body: body, timeout: 30)
            return try CheckedControl(prepared, expected: expected)
        } catch {
            throw ControlProblem(error)
        }
    }

    /// Face ID over `control`, then the change. `reason` is what the Face ID prompt says.
    func submit<Body: Encodable & Sendable, Answer: Decodable & Sendable>(
        _ control: CheckedControl, to path: String, reason: String, timeout: TimeInterval = 30,
        body: (ControlSignature) -> Body
    ) async throws -> Answer {
        let signed: ControlSignature
        do {
            let assertion = try await signer.sign(challenge: control.challenge, reason: reason)
            signed = ControlSignature(id: control.id, nonce: control.nonce, assertion: assertion)
        } catch {
            throw ControlProblem(error)
        }
        do {
            return try await api.post(path, body: body(signed), timeout: timeout)
        } catch {
            throw ControlProblem(error, sent: true)
        }
    }
}

/// Why a settings change did not complete.
enum ControlProblem: Error, Equatable, Sendable {
    /// The gate prepared something else than was asked. Nothing was signed.
    case different
    case cancelled
    case faceNotMatched
    case keyMissing
    case offline
    /// The signed change was sent and no clear answer came back, so it may or may not have happened.
    case unconfirmed
    case sessionEnded
    /// The gate did not accept the signature.
    case signatureRefused
    /// Any other refusal, by the gate's code.
    case refused(String)

    /// `sent` is true once a signed change left the phone.
    init(_ error: any Error, sent: Bool = false) {
        switch error {
        case let problem as ControlProblem: self = problem
        case _ where sent && APIError.isUnclear(error): self = .unconfirmed
        case DeviceKeyError.cancelled, is OwnerSigner.Busy, is CancellationError: self = .cancelled
        case DeviceKeyError.biometryFailed: self = .faceNotMatched
        case DeviceKeyError.keyMissing: self = .keyMissing
        case APIError.unreachable: self = .offline
        case APIError.invalidResponse: self = .refused("invalid_response")
        case APIError.http(let status, let code):
            if status == 401 {
                self = .sessionEnded
            } else if code == "verification_failed" {
                self = .signatureRefused
            } else if let code {
                self = .refused(code)
            } else if status >= 500 {
                // Not the gate's own answer: whatever stands between the phone and the gate gave up.
                self = .offline
            } else {
                self = .refused("unknown")
            }
        default: self = .refused("unknown")
        }
    }

    var message: String {
        switch self {
        case .different: "Your Mac prepared a different change than you asked for. Nothing was signed."
        case .cancelled: "Nothing was changed."
        case .faceNotMatched: "\(Biometry.here.name) did not match. Nothing was changed."
        case .keyMissing: "This iPhone can no longer approve. Set it up again from the Mac."
        case .offline: "Can't reach your Mac. Nothing was changed."
        case .unconfirmed: "No answer came back, so it is not known whether this happened. Look again before you repeat it."
        case .sessionEnded: "You were signed out. Nothing was changed."
        case .signatureRefused: "Your Mac did not accept the approval. Nothing was changed."
        case .refused: "eido could not do this. Nothing was changed."
        }
    }
}

extension Session {
    /// The session ended while something was being changed: the app checks, and asks for Face ID.
    func check(after problem: ControlProblem) async {
        if problem == .sessionEnded { _ = await refused() }
    }
}
