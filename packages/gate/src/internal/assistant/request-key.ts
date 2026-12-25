import { datesShown } from "@eido/schemas"
import { remoteIntentStatus } from "../intents"
import type { RemoteStatus } from "../intents"
import { readStep } from "../decisions/places"
import { stepRules } from "../decisions/step-rules"
import { callHash, findRequestKey } from "../request-keys"
import type { RequestKey } from "../request-keys"
import { requiredText } from "./args"
import type { Args } from "./args"
import type { AssistantContext, ToolResult } from "./types"

// The request key every proposing tool takes (#1476). A remote client that loses an answer cannot
// know whether its proposal was stored, so it names it first and sends the same call again. This is
// done here for all of those tools at once, before any of them reads anything: what a tool finds,
// such as an event that has since moved, may not make a second proposal of one call.

const KEY = {
  min: 8,
  max: 64,
  pattern: /^[A-Za-z0-9._:-]+$/,
  hint: "letters, digits and . _ : - only",
}

export const REQUEST_KEY_SCHEMA = {
  type: "string",
  minLength: KEY.min,
  maxLength: KEY.max,
  pattern: KEY.pattern.source,
  description:
    "A name you make up for this one change before you first ask for it, such as a random id. When the call fails, times out or its answer is lost, send the very same call with the same key: you get the proposal it made, as it is now, and never a second one. A different change, even by one word, takes a new key.",
}

/** The input schema of a proposing tool as clients see it, with the key it has to take. */
export function withRequestKey(
  schema: Record<string, unknown>
): Record<string, unknown> {
  const { properties, required } = schema
  return {
    ...schema,
    properties: {
      ...(properties as Record<string, unknown> | undefined),
      request_key: REQUEST_KEY_SCHEMA,
    },
    required: [
      ...((required as readonly string[] | undefined) ?? []),
      "request_key",
    ],
  }
}

/** The key a client gave, or an error it can act on. */
export function requestKeyText(raw: Args): string {
  return requiredText(raw, "request_key", KEY)
}

/** Takes the key off a call: what is left is the tool's own arguments. */
export function readRequestKey(
  tool: string,
  raw: Args
): { requestKey: RequestKey; args: Args } {
  const args = { ...raw }
  delete args["request_key"]
  const key = requestKeyText(raw)
  return { requestKey: { key, call: callHash({ tool, args }) }, args }
}

const NEXT: Readonly<Record<RemoteStatus["state"], string>> = {
  proposed: "It is being stored; check proposal_status.",
  pending:
    "It waits for the owner to approve it in eido. Nothing has changed yet.",
  approved:
    "It was let go and has not finished; check proposal_status. Do not propose it again.",
  executed: "It is done.",
  rejected: "It was turned down or withdrawn. Do not propose it again.",
  failed:
    "It did not go through, or eido cannot say; eido shows the owner why.",
  lapsed:
    "Its time was up before it ran, so nothing was done. If it is still wanted, propose it with a new request_key.",
}

/** What became of a proposal, as far as the party may know. */
export function proposalStatus(
  context: AssistantContext,
  proposalId: string
): RemoteStatus | undefined {
  const { db, party, now } = context
  return remoteIntentStatus(db, proposalId, party, now(), (intent) =>
    datesShown(readStep(stepRules(db, context.access()), party, intent))
  )
}

/** What a call answers whose key was used before, or undefined for a new key. */
export function repeatedAnswer(
  context: AssistantContext,
  requestKey: RequestKey
): ToolResult | undefined {
  const { db, party } = context
  const found = findRequestKey(db, party, requestKey)
  if (found === undefined) return undefined
  if (found === "other")
    return {
      outcome: "refused",
      message:
        "this request_key already names a different proposal; a new or changed proposal needs a new key",
    }
  const status = proposalStatus(context, found.intentId)
  if (status === undefined) throw new Error("a keyed proposal is missing")
  return {
    outcome: "ok",
    value: {
      proposalId: found.intentId,
      ...status,
      repeated: true,
      next: `This request_key was used before, so nothing new was made. ${NEXT[status.state]}`,
    },
  }
}
