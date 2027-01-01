import Foundation

/// How eido's own updates stand, as the Mac says (`StackUpdate`): the version that runs, a newer one
/// that can be approved, the update that runs now, and how the last one ended.
struct EidoUpdate: Decodable, Equatable, Sendable {
    struct Running: Decodable, Equatable, Sendable {
        let commit: String
        let since: String?
    }

    struct News: Decodable, Equatable, Sendable {
        let title: String
        let text: String
        let kind: String
    }

    struct Offer: Decodable, Equatable, Identifiable, Sendable {
        let id: String
        let from: String
        let expiresAt: String
        let commit: String
        let news: [News]
        let details: [String]
        /// How many more small changes there are than `details` lists.
        let more: Int
        let databaseChanges: Bool
        /// The steps of the setup that the owner does afterwards.
        let macSteps: [String]
        let testsNotRun: [String]
    }

    struct Run: Decodable, Equatable, Sendable {
        let commit: String
        let phase: String
        let startedAt: String
    }

    struct Last: Decodable, Equatable, Sendable {
        let from: String
        let commit: String
        let result: String
        let at: String
        let news: [News]
        let seen: Bool
        /// Going back dropped what the owner did in the app while the new version ran.
        var lost: Bool? = nil
    }

    let running: Running?
    let lookedAt: String?
    let looking: Bool
    let lookProblem: String?
    /// Why the Mac can't install an update by itself.
    let blocked: String?
    let offer: Offer?
    let run: Run?
    let last: Last?
    /// The version eido went back from. It is not offered again by itself.
    var wentBackFrom: String? = nil
}

extension EidoUpdate.Offer {
    /// What Face ID signs: this version, from this one, under this offer, until then. The gate must
    /// prepare exactly this, or nothing is signed (ADR 0024).
    var expected: ExpectedControl {
        ExpectedControl(target: "stack_update:install", payload: [
            "action": "update.install", "commit": .string(commit), "expiresAt": .string(expiresAt), "from": .string(from),
            "offer": .string(id),
        ])
    }

    /// An end that can't be read counts as past.
    func isOver(at now: Date) -> Bool { ISODate.parse(expiresAt).map { $0 <= now } ?? true }
}

/// Following an update from the moment it was approved. eido is away for a part of it, so a gap is
/// part of the plan and never an error by itself.
enum UpdateWatch: Equatable, Sendable {
    case none
    /// Approved, and the Mac has not said yet that it started. `isSure` is false when no answer came to
    /// the approval, so it is not known whether it arrived.
    case asked(at: Date, isSure: Bool, lastAt: String?)
    case running(EidoUpdate.Run, lastAt: String?)
    /// How it ended stays on screen for this visit, also once the Mac knows it was read.
    case ended(EidoUpdate.Last)
    /// The Mac answered for a while and shows no update.
    case notStarted

    /// How long the Mac may answer without a run before an approved update counts as not started.
    static let startsWithin: TimeInterval = 90

    var isFollowing: Bool {
        switch self {
        case .asked, .running: true
        case .none, .ended, .notStarted: false
        }
    }

    func taking(_ update: EidoUpdate, now: Date) -> UpdateWatch {
        if let run = update.run { return .running(run, lastAt: update.last?.at) }
        switch self {
        case .asked(let at, _, let lastAt):
            if let last = update.last, last.at != lastAt { return .ended(last) }
            return now.timeIntervalSince(at) >= Self.startsWithin ? .notStarted : self
        case .running(_, let lastAt):
            if let last = update.last, last.at != lastAt { return .ended(last) }
            return .none
        case .none, .ended, .notStarted:
            if let last = update.last, !last.seen { return .ended(last) }
            return self
        }
    }
}
