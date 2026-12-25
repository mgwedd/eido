import type { CoreApiProposalResponse } from "@eido/schemas"

/** The longest part of the owner's request that goes into the seeded question. */
export const SEED_REQUEST_MAX = 500

/** The most refused intents the seeded question names. */
const SEED_INTENTS_MAX = 5

/** A question asked on the owner's behalf, and the request it is about. */
export interface AskSeed {
  question: string
  /** The owner's request as they typed it, for the retry under the answer. */
  request: string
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
 * The question that asks why a request was policy-rejected: the gate refused every intent it was
 * given and said why. Nothing else qualifies: a model failure (`rejected`), a reply with no
 * action, a connector question, or a proposal where any intent was stored, asks nothing more. The question holds the owner's request text, each refused intent's kind and the gate's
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
    question: `eido couldn't make this request: "${excerpt(request)}". The gate refused ${shown}. Which connector or setting is behind that, and how do I change it?`,
    request: request.trim(),
  }
}
