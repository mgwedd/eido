import Foundation

/// Text in a proposal that tried to pass as instructions, as the gate flagged it.
struct InjectionFlag: Decodable, Equatable, Sendable {
    let reasons: [String]
}

struct RepliesMost: Decodable, Equatable, Sendable {
    let see: Int
    let hide: [String]
}

/// Schema `gate-intent-routine`: the routine that proposed a change, by the name the owner gave it.
struct IntentRoutine: Decodable, Equatable, Sendable {
    let id: String
    let name: String
    /// When the last one it proposed was carried out.
    var last: String? = nil
    /// The owner changed what this step does since then.
    var changed: Bool? = nil

    var line: String { "From your routine \(ApprovalText.line(name))" }

    /// That this one is no longer the same as the last, or when that one went. The year only when it
    /// is another.
    func sinceLast(now: Date) -> String? {
        if changed == true { return "You changed it since the last one went." }
        guard let last, let date = ISODate.parse(last) else { return nil }
        var style = Date.FormatStyle(locale: Locale(identifier: "en_US")).month(.wide).day()
        if Calendar.current.component(.year, from: date) != Calendar.current.component(.year, from: now) {
            style = style.year()
        }
        return "The last one went on \(date.formatted(style))."
    }
}

/// A proposal the gate prepared for the owner to decide (`GatePrepareApproval`): the exact payload,
/// its hash and a single-use nonce. Preparing again replaces the nonce.
struct PreparedApproval: Decodable, Equatable, Sendable {
    let intentId: String
    let kind: String
    /// Who asked for it: `eido`, or a party of the access rules.
    let party: String
    let origin: String
    let payload: String
    let payloadHash: String
    let nonce: String
    let documentIds: [String]
    let editedFrom: String?
    let rationale: String?
    /// `gate` when another party asked for it: the gate then wrote the rationale, which says why it
    /// waits. Absent when the model wrote it.
    let rationaleFrom: String?
    /// The sentences at the end of the gate's rationale that warn the owner, in the order they stand there.
    var warnings: [String]?
    let injection: InjectionFlag?
    /// `tap` when the gate takes the owner's tap for this one: eido can undo it and nobody else is
    /// told. Anything else, or nothing, is signed.
    var confirm: String?
    /// The Mac was restored from a backup, and this may have been done after that was made.
    var mayHaveRun: Bool?
    /// What the gate knows of it beside the payload. Never part of what is hashed or signed.
    var about: ApprovalAbout?
    /// When it lapses if nobody decides it.
    var lapsesAt: String? = nil
    /// The most the owner's rules let through of a reply, when the email asks to hear them and the
    /// rules allow less than all. Display-only.
    var repliesMost: RepliesMost? = nil
    /// The routine that proposed it, from the gate's own record. Display-only.
    var routine: IntentRoutine? = nil

    /// Whether the gate says the same beside the payload: what it is about, and what warns of it.
    func isTold(as other: PreparedApproval) -> Bool {
        about == other.about && warnings == other.warnings && injection == other.injection
            && repliesMost == other.repliesMost && routine == other.routine && mayHaveRun == other.mayHaveRun
    }
}

/// A proposal whose payload this iPhone checked: the text hashes to what the gate said, it has one
/// reading, and it is of the kind the gate named.
///
/// Screens draw an approval only from `payload`, and `Approver` signs only a `CheckedApproval`, so
/// what is shown and what is signed come from the same bytes.
struct CheckedApproval: Equatable, Sendable {
    let prepared: PreparedApproval
    /// The whole signed payload: `kind`, `args`, and what stands beside them.
    let payload: JSONValue

    var intentId: String { prepared.intentId }
    var kind: String { prepared.kind }
    var args: JSONValue { payload["args"] ?? .object([:]) }
    /// Only the gate can say that a tap is enough, and it checks again when the tap arrives.
    var needsFace: Bool { prepared.confirm != "tap" }

    /// Throws `ApprovalProblem.changed` when the payload is not what its hash says.
    init(_ prepared: PreparedApproval) throws {
        guard ApprovalChallenge.hash(of: prepared.payload) == prepared.payloadHash else {
            throw ApprovalProblem.changed
        }
        guard let payload = try? StrictJSON.parse(prepared.payload),
              payload["kind"]?.string == prepared.kind, payload["args"]?.members != nil
        else { throw ApprovalProblem.unreadable }
        self.prepared = prepared
        self.payload = payload
    }

    /// The hash of the payload that is shown, worked out here.
    var payloadHash: String { ApprovalChallenge.hash(of: prepared.payload) }

    fileprivate var challengeItem: ApprovalChallenge.Item {
        ApprovalChallenge.Item(payloadHash: payloadHash, intentId: prepared.intentId, nonce: prepared.nonce)
    }

    /// The challenge that approves this one proposal.
    var challenge: String { ApprovalChallenge.single(challengeItem) }

    /// The challenge that approves several, in the order shown.
    static func batchChallenge(_ approvals: [CheckedApproval]) -> String {
        ApprovalChallenge.batch(approvals.map(\.challengeItem))
    }
}

/// Why an approval step did not complete.
enum ApprovalProblem: Error, Equatable, Sendable {
    /// The payload is not the one its hash names. Nothing was signed.
    case changed
    /// The payload has no single reading, or is not of the kind named. Nothing was signed.
    case unreadable
    case alreadyDecided
    case notFound
    /// The owner's rules no longer let this be done, so the gate let it go.
    case closed
    /// It waited too long, or what it was about moved on, so the gate let it go.
    case lapsed
    /// An edit that would need another kind of approval, so the gate did not keep it.
    case tierChanged
    /// The gate refused the edited values, in its own words.
    case invalid
    case cancelled
    case faceNotMatched
    case keyMissing
    case offline
    /// The decision was sent and no answer came back, so it may or may not have been taken.
    case unconfirmed
    case refused

    /// `sent` is true once a decision left the phone.
    init(_ error: any Error, sent: Bool = false) {
        switch error {
        case let problem as ApprovalProblem: self = problem
        case _ where sent && APIError.isUnclear(error): self = .unconfirmed
        case BatchProblem.unconfirmed: self = .unconfirmed
        case BatchProblem.refused(let reason, _):
            // What a tap is refused for. Whatever else it was, nothing was approved.
            switch reason {
            case "not_found", "not_pending": self = .notFound
            case "changed": self = .changed
            default: self = .refused
            }
        case DeviceKeyError.cancelled, is OwnerSigner.Busy, is CancellationError: self = .cancelled
        case DeviceKeyError.biometryFailed: self = .faceNotMatched
        case DeviceKeyError.keyMissing: self = .keyMissing
        case APIError.unreachable: self = .offline
        case APIError.http(_, let code):
            switch code {
            case "already_decided": self = .alreadyDecided
            case "not_found": self = .notFound
            case "forbidden" where sent: self = .closed
            case "lapsed": self = .lapsed
            case "tier_changed": self = .tierChanged
            case "invalid_request": self = .invalid
            case "approval_mismatch", "hash_mismatch": self = .changed
            default: self = .refused
            }
        default: self = .refused
        }
    }

    var message: String {
        switch self {
        case .changed: "This is not what eido was going to do any more. Nothing was approved."
        case .unreadable: "eido can't show all of this, so it can't be approved here. You can still turn it down."
        case .alreadyDecided: "This was already decided."
        case .notFound: "This is no longer waiting."
        case .closed: "Your rules no longer let this be done, so it was let go."
        case .lapsed: "This waited too long, or what it was about moved on, so eido let it go. Nothing was done."
        case .tierChanged: "This change needs a different kind of approval, so it was not saved. Turn it down and ask again."
        case .invalid: "eido could not accept these changes."
        case .cancelled: "Nothing was approved."
        case .faceNotMatched: "\(Biometry.here.name) did not match. Nothing was approved."
        case .keyMissing: "This iPhone can no longer approve. Set it up again from the Mac."
        case .offline: "Can't reach your Mac. Nothing was approved."
        case .unconfirmed: "No answer came back, so this may or may not be approved. It never runs twice. Check What eido did."
        case .refused: "eido refused this. Nothing was approved."
        }
    }
}
