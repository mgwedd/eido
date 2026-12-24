import type {
  GateAlteredApproval,
  GateAlteredDiscarded,
  GateAlteredText,
} from "@eido/schemas"
import {
  alteredApproval,
  discardAltered,
  resendApproved,
  approvedIntent,
} from "../altered-approval"
import type { AlteredRefusal } from "../altered-approval"
import { issueNonce } from "../approvals"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"
import { messagesSendRefusal } from "../messages/refusal"
import type { MessagesSendRefusalCode } from "../messages/refusal"
import { prepared } from "./approvals"
import { invalid, jsonBody } from "./shared"
import type { PhoneState } from "./types"

/** The schema's limit on a payload shown. Every kind the owner writes text in fits whole. */
export const MAX_SHOWN_CHARS = 200_000

const shown = (payload: string): GateAlteredText => ({
  payload: payload.slice(0, MAX_SHOWN_CHARS),
  cut: payload.length > MAX_SHOWN_CHARS,
})

const NOT_WAITING = "this change is not one that was stopped as altered"

const REFUSALS = {
  not_found: [404, "not_found", "no such intent"],
  not_altered: [409, "already_decided", NOT_WAITING],
  already_decided: [409, "already_decided", "it was put up again and decided"],
  may_have_run: [409, "already_decided", "it may have gone out already"],
  already_again: [
    409,
    "already_decided",
    "the same change was asked for again",
  ],
  no_copy: [409, "unavailable", "there is no copy of what was approved"],
  copy_changed: [409, "unavailable", "the copy no longer matches the approval"],
  copy_differs: [409, "unavailable", "what waits is not what was approved"],
  invalid_payload: [422, "invalid_request", "eido can no longer propose this"],
  forbidden: [403, "forbidden", "policy forbids this now"],
} as const satisfies Record<
  AlteredRefusal,
  readonly [number, Parameters<typeof apiError>[1], string]
>

function refusal(code: AlteredRefusal): Reply {
  const [status, error, message] = REFUSALS[code]
  return apiError(status, error, message)
}

/** GET: what the owner approved and what it became, for display. */
export function alteredView(state: PhoneState, id: string): Reply {
  const altered = alteredApproval(state.db, id)
  if (typeof altered === "string") return refusal(altered)
  const { signed, became, ...rest } = altered
  const body: GateAlteredApproval = {
    ...rest,
    ...(signed === undefined ? {} : { approved: shown(signed) }),
    became: shown(became),
  }
  return { status: 200, body }
}

/** The reply that refuses a POST that is not `{}` for an id that can exist. */
async function badRequest(
  request: GateRequest,
  id: string
): Promise<Reply | undefined> {
  const body = await jsonBody(request)
  if (!body.ok) return body.reply
  if (
    typeof body.value !== "object" ||
    body.value === null ||
    Array.isArray(body.value) ||
    Object.keys(body.value).length !== 0
  )
    return invalid("an empty request", ["expected an empty object"])
  return id.length > 64
    ? apiError(400, "invalid_request", "the intent id is invalid")
    : undefined
}

/**
 * POST: a new pending intent with what the owner approved, prepared as POST /approvals/:id/nonce
 * prepares any, so the device signs it through the ordinary decision route. Nothing is sent here.
 */
export async function resendAltered(
  state: PhoneState,
  request: GateRequest,
  id: string
): Promise<Reply> {
  const bad = await badRequest(request, id)
  if (bad !== undefined) return bad
  const intent = approvedIntent(state.db, id)
  let messagesRefusal: MessagesSendRefusalCode | undefined
  if (intent?.kind === "messages.send") {
    // The conversation may have changed since they approved it, as for a new proposal.
    try {
      if (state.messages === undefined) throw new Error("no reader")
      messagesRefusal = messagesSendRefusal(
        intent.args,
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
  const result = resendApproved(state.db, state.policy, id, messagesRefusal)
  if (!result.ok) return refusal(result.code)
  if (result.created) state.push?.notifyPending()
  return prepared(state, issueNonce(state.db, result.intentId))
}

/** POST: the owner drops the altered change. */
export async function discardAlteredRoute(
  state: PhoneState,
  request: GateRequest,
  id: string
): Promise<Reply> {
  const bad = await badRequest(request, id)
  if (bad !== undefined) return bad
  const result = discardAltered(state.db, id)
  if (!result.ok) return refusal(result.code)
  const body: GateAlteredDiscarded = { id, discarded: true }
  return { status: 200, body }
}
