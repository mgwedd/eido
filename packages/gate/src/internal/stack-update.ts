import type { DatabaseSync } from "node:sqlite"
import type { StackUpdate } from "@eido/schemas"
import { append } from "./audit"
import { canonicalize, hashCanonicalString, payloadHash } from "./canonical"
import {
  ControlApprovalStale,
  controlApprovalChallenge,
  prepareControlApproval,
  withControlApproval,
} from "./control-approvals"
import type {
  ControlAuthorization,
  PreparedControlApproval,
} from "./control-approvals"
import type { Log } from "./http"
import type { Clock } from "./sessions"
import type { SupervisorClient } from "./supervisor-client"
import { sha256 } from "./webauthn"

// An app update the owner approves (ADR 0025). The stack supervisor makes the offer and installs
// it; the gate only prepares the ceremony, verifies the signature and writes the audit rows. An
// approval changes no signed value and none of its actions is one of the checkpoint's
// CONTROL_ACTIONS, so the control state stays as it was and the version before can still open the
// database when an update goes back.

/** The one control target an update is signed under. */
export const UPDATE_TARGET = "stack_update:install"

export type UpdateOffer = NonNullable<StackUpdate["offer"]>

/** What the owner signs for this offer: the exact commit, what it replaces, and until when. */
function updatePayload(offer: UpdateOffer) {
  return {
    action: "update.install",
    commit: offer.commit,
    expiresAt: offer.expiresAt,
    from: offer.from,
    offer: offer.id,
  }
}

const live = (offer: UpdateOffer, now: Clock): boolean =>
  now().getTime() < Date.parse(offer.expiresAt)

/**
 * Prepares the ceremony for the offer the owner was shown. Undefined when the supervisor offers
 * another commit by now, or nothing, or the offer ran out.
 */
export function prepareUpdate(
  db: DatabaseSync,
  offer: UpdateOffer | undefined,
  commit: string,
  now: Clock
): (PreparedControlApproval & { challenge: string }) | undefined {
  if (offer === undefined || offer.commit !== commit || !live(offer, now))
    return undefined
  const prepared = prepareControlApproval(
    db,
    "policy.set",
    UPDATE_TARGET,
    updatePayload(offer)
  )
  return { ...prepared, challenge: controlApprovalChallenge(prepared) }
}

/** `stale`: the approval waited too long, or another one was asked for since (`error` says which). */
export type UpdateRefusal =
  | { ok: false; code: "not_offered" | "verification_failed" }
  | { ok: false; code: "stale"; error: ControlApprovalStale }

/** Records that an update did not start, with the reason's code and a hash of what was signed. */
export function auditUpdateRefused(
  db: DatabaseSync,
  commit: string | undefined,
  payload: string,
  outcome: string
): void {
  append(db, {
    actor: "approver",
    action: "update.refused",
    target: commit ?? "stack_update",
    detailHash: payloadHash({
      outcome,
      payload_sha256: sha256(payload).toString("hex"),
    }),
  })
}

/**
 * Accepts the owner's signature for exactly the offer that stands now. An approval lasts five
 * minutes, but its offer can run out before that, so the offer's end is checked here too. Nothing is
 * installed by this; the supervisor checks the same signature again itself.
 */
export function approveUpdate(
  db: DatabaseSync,
  offer: UpdateOffer | undefined,
  payload: string,
  authorization: ControlAuthorization,
  now: Clock
): { ok: true } | UpdateRefusal {
  const refuse = (refusal: UpdateRefusal): UpdateRefusal => {
    auditUpdateRefused(db, offer?.commit, payload, refusal.code)
    return refusal
  }
  if (
    offer === undefined ||
    canonicalize(updatePayload(offer)) !== payload ||
    !live(offer, now)
  )
    return refuse({ ok: false, code: "not_offered" })
  const updateHash = hashCanonicalString(payload)
  try {
    withControlApproval(
      db,
      "policy.set",
      UPDATE_TARGET,
      updateHash,
      authorization,
      (approvalRefHash) => ({
        result: undefined,
        auditSeq: append(db, {
          actor: "approver",
          action: "update.approved",
          target: offer.commit,
          detailHash: payloadHash({ updateHash, approvalRefHash }),
        }).seq,
      })
    )
    return { ok: true }
  } catch (error) {
    return refuse(
      error instanceof ControlApprovalStale
        ? { ok: false, code: "stale", error }
        : { ok: false, code: "verification_failed" }
    )
  }
}

/**
 * Writes how the last update ended, once: the supervisor's journal gives it a fixed end time, so
 * the same end is the same row. An update that changed nothing, or is stuck, is not a new version
 * in either direction and gets no row.
 */
export function recordUpdateEnd(
  db: DatabaseSync,
  last: StackUpdate["last"]
): void {
  if (last?.result !== "installed" && last?.result !== "went_back") return
  const action =
    last.result === "installed" ? "update.installed" : "update.went_back"
  const detailHash = payloadHash({
    at: last.at,
    commit: last.commit,
    from: last.from,
    result: last.result,
  })
  const written = db
    .prepare(
      "SELECT 1 FROM audit_log WHERE action = ? AND target = ? AND detail_hash = ?"
    )
    .get(action, last.commit, detailHash)
  if (written !== undefined) return
  append(db, { actor: "system", action, target: last.commit, detailHash })
}

const UPDATE_END_POLL_MS = 5_000
/** An update that has not ended by then is stuck, which the owner sees on the update card. */
const UPDATE_END_GIVE_UP_MS = 30 * 60_000

/**
 * Asks the supervisor how the update that started this gate ended, until it has: the supervisor
 * may start after the gate, and an update only ends once the new gate answers. Returns the
 * function that stops asking.
 */
export function watchUpdateEnd(options: {
  supervisor: Pick<SupervisorClient, "update">
  db: DatabaseSync
  log: Log
  pollMs?: number
  giveUpMs?: number
}): () => void {
  const pollMs = options.pollMs ?? UPDATE_END_POLL_MS
  let left = Math.ceil((options.giveUpMs ?? UPDATE_END_GIVE_UP_MS) / pollMs)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const look = async (): Promise<void> => {
    let update: StackUpdate | undefined
    try {
      update = await options.supervisor.update()
    } catch {
      // Not up yet, or it has no answer: ask again.
    }
    if (stopped) return
    if (update !== undefined && update.run === undefined) {
      try {
        recordUpdateEnd(options.db, update.last)
      } catch {
        options.log("update_end_not_recorded")
      }
      return
    }
    left -= 1
    if (left <= 0) return
    timer = setTimeout(() => void look(), pollMs)
    timer.unref()
  }
  void look()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
