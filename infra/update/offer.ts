// What the owner is offered and what counts as their yes. The supervisor makes the offer and checks
// the signature itself, against the key in the gate's own database, so neither the page, the gate's
// word nor anything on the network can start an update.
import { randomBytes } from "node:crypto"

import { verifyControlAssertion } from "@eido/gate"
import type { StackUpdate, StackUpdateStart } from "@eido/schemas"

import { askChecks, type Ask } from "./checks.ts"
import type { Found, LookProblem } from "./history.ts"
import type { Source } from "./source.ts"

export type Offer = NonNullable<StackUpdate["offer"]>

export const UPDATE_TARGET = "stack_update:install"
export const OFFER_MS = 30 * 60_000
/** An offer about to run out is replaced when the card asks, so there is time to sign. */
const RENEW_MS = 3 * 60_000

/** The canonical JSON (RFC 8785) the owner signs: sorted keys, and only plain ASCII strings. */
export const offerPayload = (offer: Offer): string =>
  JSON.stringify({
    action: "update.install",
    commit: offer.commit,
    expiresAt: offer.expiresAt,
    from: offer.from,
    offer: offer.id,
  })

/**
 * Holds at most one offer, in memory: a supervisor that restarts forgets it and makes a new one.
 * The found version comes from the last look; it is looked at again before anything is installed.
 */
export function createOffers(now: () => number) {
  let held: { offer: Offer; until: number } | undefined
  return {
    /** The offer for `found`, the one already made while it still has time. */
    for(found: Found): Offer {
      const left = held === undefined ? 0 : held.until - now()
      if (
        held !== undefined &&
        held.offer.commit === found.commit &&
        held.offer.from === found.from &&
        left > RENEW_MS &&
        left <= OFFER_MS
      )
        return held.offer
      const until = now() + OFFER_MS
      const shown = { ...found }
      delete shown.node
      const offer: Offer = {
        id: randomBytes(32).toString("base64url"),
        expiresAt: new Date(until).toISOString(),
        ...shown,
      }
      held = { offer, until }
      return offer
    },
    /** The offer `payload` is exactly, while it stands. */
    standing(payload: string): Offer | undefined {
      if (held === undefined) return undefined
      const left = held.until - now()
      return left > 0 &&
        left <= OFFER_MS &&
        offerPayload(held.offer) === payload
        ? held.offer
        : undefined
    },
    /** Takes the offer away: it was used, or nothing is offered now. */
    clear(): void {
      held = undefined
    },
  }
}

/** The signing key as the gate's database holds it. */
export type Credential = {
  publicKey: string
  kind: unknown
  revoked: boolean
}

/** Whether the owner's device signed exactly this offer; the reason goes to the log only. */
export function checkApproval(
  start: StackUpdateStart,
  offer: Offer,
  webAuthn: { rpId: string; origin: string },
  credential: Credential | undefined
): { ok: true } | { ok: false; reason: string } {
  if (credential === undefined) return { ok: false, reason: "unknown_key" }
  if (credential.revoked) return { ok: false, reason: "revoked_key" }
  const checked = verifyControlAssertion({
    webAuthn,
    target: UPDATE_TARGET,
    payload: offerPayload(offer),
    approvalId: start.approvalId,
    nonce: start.nonce,
    assertion: start.assertion,
    credential: { publicKey: credential.publicKey, kind: credential.kind },
  })
  return checked.ok ? { ok: true } : { ok: false, reason: checked.reason }
}

/** The newest commits looked at for one that passed; GitHub answers 60 questions an hour. */
const MAX_LOOKED_AT = 10

export type Looked =
  | { kind: "found"; commit: string; testsNotRun: string[] }
  | { kind: "current" }
  | { kind: "problem"; problem: LookProblem }

/** Finds the newest commit of `main` after `running` whose checks passed. */
export async function findNewer(
  source: Pick<Source, "fetchMain" | "main" | "isAncestor" | "newer">,
  ask: Ask,
  running: string,
  signal?: AbortSignal
): Promise<Looked> {
  const problem = (kind: LookProblem): Looked => ({
    kind: "problem",
    problem: kind,
  })
  if (!(await source.fetchMain(signal))) return problem("offline")
  const main = await source.main()
  if (main === undefined) return problem("offline")
  if (main === running) return { kind: "current" }
  // Also when `main` was rewritten, or this Mac runs a branch.
  if (!(await source.isAncestor(running, main))) return problem("not_on_main")
  let newest: LookProblem | undefined
  for (const commit of await source.newer(running, MAX_LOOKED_AT)) {
    // On a side of a merge the running version was never on.
    if (!(await source.isAncestor(running, commit))) continue
    const checks = await askChecks(ask, commit)
    switch (checks.kind) {
      case "passed":
        return { kind: "found", commit, testsNotRun: checks.notRun }
      case "offline":
        return problem("offline")
      case "refused":
        return problem("github_refused")
      default:
        newest ??=
          checks.kind === "waiting" ? "checks_waiting" : "checks_failed"
    }
  }
  return newest === undefined ? { kind: "current" } : problem(newest)
}

/** The same three questions about exactly `commit`, asked again right before it is installed. */
export async function stillGood(
  source: Pick<Source, "fetchMain" | "main" | "isAncestor">,
  ask: Ask,
  running: string,
  commit: string,
  signal?: AbortSignal
): Promise<LookProblem | undefined> {
  if (!(await source.fetchMain(signal))) return "offline"
  const main = await source.main()
  if (
    main === undefined ||
    !(await source.isAncestor(commit, main)) ||
    !(await source.isAncestor(running, commit))
  )
    return "not_on_main"
  const checks = await askChecks(ask, commit)
  switch (checks.kind) {
    case "passed":
      return undefined
    case "waiting":
      return "checks_waiting"
    case "failed":
      return "checks_failed"
    case "offline":
      return "offline"
    case "refused":
      return "github_refused"
  }
}
