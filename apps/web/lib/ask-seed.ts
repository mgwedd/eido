import type { CoreApiProposalResponse } from "@eido/schemas"

/** The longest part of the owner's request that goes into the seeded question. */
export const SEED_REQUEST_MAX = 500

/** The most refused intents the seeded question names. */
const SEED_INTENTS_MAX = 5

/** A question Ask is sent on the owner's behalf, and the request it is about. */
export interface AskSeed {
  question: string
  /** The refused request as the owner typed it, for its retry in Ask. Absent for a plain question. */
  request?: string
}

type ProposedIntent = CoreApiProposalResponse["intents"][number]

function excerpt(request: string): string {
  const flat = request.replace(/\s+/g, " ").trim()
  return flat.length > SEED_REQUEST_MAX
    ? `${flat.slice(0, SEED_REQUEST_MAX - 1)}…`
    : flat
}

function refusal(intent: ProposedIntent): string | null {
  return intent.state === "rejected" && intent.reason !== undefined
    ? `${intent.kind} (${intent.reason})`
    : null
}

/**
 * The question that sends a policy-rejected request to Ask: the gate refused every intent it was
 * given and said why. Nothing else qualifies: a model failure (`rejected`), a reply with no
 * action, a connector question, or a proposal where any intent was stored, stays in the request
 * box. The question holds the owner's request text, each refused intent's kind and the gate's
 * reason code, and no message or file content.
 */
export function rejectionSeed(
  request: string,
  response: CoreApiProposalResponse
): AskSeed | undefined {
  if (response.status !== "proposed" || response.intents.length === 0)
    return undefined
  const refusals = response.intents.map(refusal)
  const refused = [...new Set(refusals)].filter(
    (item): item is string => item !== null
  )
  if (refusals.includes(null)) return undefined
  const shown = refused.slice(0, SEED_INTENTS_MAX).join(", ")
  return {
    question: `Eido couldn't make this request: "${excerpt(request)}". The gate refused ${shown}. Which connector or setting is behind that, and how do I change it?`,
    request: request.trim(),
  }
}

let pending: AskSeed | undefined

/** Called before navigating to Ask: the page sends this question once when it mounts. */
export function setAskSeed(seed: AskSeed): void {
  pending = seed
}

/** Returns the seed set by `setAskSeed` once, then nothing: a reload or a Back sends nothing. */
export function takeAskSeed(): AskSeed | undefined {
  const seed = pending
  pending = undefined
  return seed
}
