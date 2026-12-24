import Foundation
import Observation

/// What became of the last thing the owner did to one change here.
struct ActivityNote: Equatable, Sendable {
    let text: String
    var isProblem = false
}

/// Everything the owner can do to a change after it was decided. Each is sent once and never again
/// by itself; when no answer comes back, the note says that it is not known.
@MainActor
@Observable
final class ActivityChanges {
    /// The changes with a request on its way.
    private(set) var running: Set<String> = []
    private(set) var notes: [String: ActivityNote] = [:]
    /// Settled here, so nothing is asked about them any more, whatever an older read still says.
    private(set) var settled: Set<String> = []

    private let gate: GateClient
    private let changed: @MainActor () -> Void
    private let refused: @MainActor () async -> Bool

    init(
        gate: GateClient, changed: @escaping @MainActor () -> Void, refused: @escaping @MainActor () async -> Bool
    ) {
        self.gate = gate
        self.changed = changed
        self.refused = refused
    }

    /// Runs the stored way back for a change that has one.
    func undo(_ id: String) async {
        await run(id) {
            try await self.gate.activityUndo(id)
            return ActivityNote(text: "Undone.")
        } problem: { error in
            switch error {
            case APIError.http(let status, _) where status == 404 || status == 409:
                "This can't be undone any more."
            default:
                // The gate answers the same for an undo that failed and one that may have run.
                "It is not known whether this was undone. Check the app it changed."
            }
        }
    }

    /// Runs an approved change that never ran. Its approval still stands, so nothing is signed again.
    func tryAgain(_ id: String) async {
        await run(id) {
            switch try await self.gate.activityRetry(id).execution {
            case "executed":
                self.settled.insert(id)
                return ActivityNote(text: "Done. It ran this time.")
            case "refused": return ActivityNote(text: "Tried again. It still did not run.", isProblem: true)
            case "failed": return ActivityNote(text: "Tried again. It did not go through.", isProblem: true)
            default: return ActivityNote(text: "Tried again. It may not have gone through.", isProblem: true)
            }
        } problem: { error in
            switch error {
            case APIError.http(409, "tier_changed"):
                "Not tried again. Your settings no longer let this run without asking. Ask for it again, then approve it."
            case APIError.http(let status, _) where status == 404 || status == 409:
                "Not tried again. It is no longer waiting to run."
            case _ where !APIError.isUnclear(error):
                "Your Mac could not run it."
            default:
                "No answer came back, so it is not known whether it ran. It never runs twice."
            }
        }
    }

    /// Records whether a change with an unknown ending happened. Nothing is sent and nothing runs.
    func say(_ id: String, happened: Bool) async {
        await settle(
            id, { try await self.gate.activityResolve(id, happened: happened) },
            saved: happened ? "Saved as done." : "Saved as not done. Ask for it again if you still want it.",
            turnedDown: "It may still be running. Try again in a minute.",
            unsaved: "Your answer does not show as saved. Try again.",
            unseen: "Can't reach your Mac, so it is not known whether your answer was saved.")
    }

    /// Lets an altered change go. It never ran, and now it never will.
    func discard(_ id: String, kind: String) async {
        let nothing = ActivityIssue.nothingHappened(kind)
        await settle(
            id, { try await self.gate.activityDiscardAltered(id) }, saved: "Discarded. \(nothing)",
            turnedDown: "This can't be discarded here. \(nothing)",
            unsaved: "This does not show as discarded. Try again. \(nothing)",
            unseen: "Can't reach your Mac, so it is not known whether this was discarded. \(nothing)")
    }

    /// Puts what was approved up for a new approval, and returns the id of that proposal. It must be
    /// the text of `copy`, which is on screen, or it is not opened. Nothing is signed here.
    func again(_ copy: AlteredCopy) async -> String? {
        let id = copy.altered.id
        var made: String?
        await run(id) {
            let approval = try CheckedApproval(try await self.gate.activityResend(id))
            guard copy.isApproved(approval) else { throw ApprovalProblem.changed }
            made = approval.intentId
            return nil
        } problem: { error in
            switch error {
            case is ApprovalProblem:
                "It is not what you approved. Nothing was sent."
            case APIError.http(let status, _) where status == 404 || status == 409:
                "This can't be made again from here. Ask for it again."
            case _ where !APIError.isUnclear(error):
                "Your Mac could not make it again. Nothing was sent."
            default:
                "No answer came back, so it is not known whether a new one was made. Look in Waiting for you. Nothing was sent."
            }
        }
        return made
    }

    /// Proposes moving a saved draft to the trash, and returns the id of that proposal.
    func discardDraft(_ id: String) async -> String? {
        var made: String?
        await run(id) {
            made = try await self.gate.activityDiscardDraft(id)
            return nil
        } problem: { error in
            switch error {
            case APIError.http(let status, _) where status == 404 || status == 409:
                "This draft can't be discarded from here. Delete it in the mail app."
            case _ where !APIError.isUnclear(error):
                "Your Mac could not do that. The draft is still there."
            default:
                "No answer came back. Look in Waiting for you before you try again. The draft is still there."
            }
        }
        return made
    }

    /// The answer to a question can be lost, so the list of open ones decides: a change that has
    /// left it was settled, by this answer or an earlier one.
    private func settle(
        _ id: String, _ save: @escaping @MainActor () async throws -> Void, saved: String, turnedDown: String,
        unsaved: String, unseen: String
    ) async {
        await run(id) {
            var isTurnedDown = false
            do {
                try await save()
                self.settled.insert(id)
                return ActivityNote(text: saved)
            } catch APIError.http(let status, _) where status == 401 || status == 403 {
                throw APIError.http(status: status, code: nil)
            } catch APIError.http(let status, _) where status == 409 {
                isTurnedDown = true
            } catch {}
            guard let open = try? await self.gate.activityNotRun() else {
                return ActivityNote(text: isTurnedDown ? turnedDown : unseen, isProblem: true)
            }
            guard open.contains(where: { $0.id == id }) else {
                self.settled.insert(id)
                return ActivityNote(text: "This one is settled now.")
            }
            return ActivityNote(text: isTurnedDown ? turnedDown : unsaved, isProblem: true)
        } problem: { _ in unseen }
    }

    /// One request at a time for one change, then a new read of everything it may have changed.
    private func run(
        _ id: String, _ step: () async throws -> ActivityNote?, problem: (any Error) -> String
    ) async {
        guard running.insert(id).inserted else { return }
        notes[id] = nil
        defer { running.remove(id) }
        do {
            notes[id] = try await step()
        } catch {
            if case APIError.http(403, "forbidden") = error {
                notes[id] = ActivityNote(text: "Your rules do not allow this now. Nothing was sent.", isProblem: true)
            } else if LoadProblem(error) == .refused {
                notes[id] = ActivityNote(text: "Eido turned this down.", isProblem: true)
                if await refused() { return }
            } else {
                notes[id] = ActivityNote(text: problem(error), isProblem: true)
            }
        }
        changed()
    }
}
