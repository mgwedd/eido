import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { issueNonce } from "../approvals"
import { renewable, renewIntent } from "../intents"
import type { RenewResult } from "../intents"
import { messagesSendRefusal } from "../messages/refusal"
import type { MessagesSendRefusalCode } from "../messages/refusal"
import type { Clock } from "../sessions"
import { prepared } from "./approvals"
import { lapsedReply } from "./lapsed"
import { notEmptyRequest } from "./shared"
import type { PhoneState } from "./types"

const REFUSALS = {
  not_found: apiError(404, "not_found", "no such intent"),
  not_lapsed: apiError(409, "already_decided", "this one did not lapse"),
  already_decided: apiError(
    409,
    "already_decided",
    "it was put up again and decided"
  ),
  already_again: apiError(
    409,
    "already_decided",
    "the same change was asked for again"
  ),
  restored: apiError(
    409,
    "already_decided",
    "eido was restored from a backup since, so this may have been done already"
  ),
  began: lapsedReply("lapsed_event_began"),
  over: apiError(
    409,
    "lapsed",
    "Its routine made a newer one, or you changed it since"
  ),
  invalid_payload: apiError(
    422,
    "invalid_request",
    "eido can no longer propose this"
  ),
  forbidden: apiError(403, "forbidden", "your rules do not allow this now"),
} as const satisfies Record<Extract<RenewResult, { ok: false }>["code"], Reply>

/**
 * POST /approvals/:id/again: a new pending intent with what lapsed, prepared as POST
 * /approvals/:id/nonce prepares any, so it is approved through the ordinary routes. Nothing runs
 * here.
 */
export async function again(
  state: PhoneState,
  request: GateRequest,
  id: string,
  now: Clock
): Promise<Reply> {
  const bad = await notEmptyRequest(request, id)
  if (bad !== undefined) return bad
  const at = now().getTime()
  const found = renewable(state.db, id, at)
  let messagesRefusal: MessagesSendRefusalCode | undefined
  if (found.ok && found.intent.kind === "messages.send") {
    // The conversation may have changed since it was proposed, as for a new proposal.
    try {
      if (state.messages === undefined) throw new Error("no reader")
      messagesRefusal = messagesSendRefusal(
        found.intent.args,
        await state.messages.conversations()
      )
    } catch {
      return apiError(
        503,
        "unavailable",
        "the Messages reader is not available"
      )
    }
  }
  const result = renewIntent(state.db, state.policy, id, at, messagesRefusal)
  if (!result.ok) return REFUSALS[result.code]
  if (result.created) state.push?.notifyPending()
  return prepared(state, issueNonce(state.db, result.intentId, now()))
}
