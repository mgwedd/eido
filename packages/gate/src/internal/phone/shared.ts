import type { GateApiError } from "@eido/schemas"
import type { BatchRefusal } from "../batch-approval"
import { apiError } from "../http"
import type { GateRequest, Reply } from "../http"

type Json = { ok: true; value: unknown } | { ok: false; reply: Reply }

export async function jsonBody(request: GateRequest): Promise<Json> {
  const body = await request.body()
  if (!body.ok) {
    return {
      ok: false,
      reply: apiError(413, "invalid_request", "the body is over 1 MiB"),
    }
  }
  try {
    return { ok: true, value: JSON.parse(body.text) }
  } catch {
    return {
      ok: false,
      reply: apiError(400, "invalid_request", "the body is not valid JSON"),
    }
  }
}

export function invalid(what: string, errors: readonly string[]): Reply {
  return apiError(
    400,
    "invalid_request",
    `the body is not ${what}: ${(errors[0] ?? "").slice(0, 200)}`
  )
}

/** The reply that refuses a POST that is not `{}` for an id that can exist. */
export async function notEmptyRequest(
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

const REFUSAL_TEXT: Readonly<Record<BatchRefusal, string>> = {
  duplicate: "the batch names an item twice",
  not_found: "no such intent",
  not_pending: "an item is no longer pending",
  stale: "an item was prepared again since it was signed",
  changed: "an item no longer matches its payload hash",
  ineligible: "an item can only be approved on its own",
  signature: "the approval was refused",
}

/** Why nothing was approved, and the item that stopped it. */
export function approvalRefused(
  reason: BatchRefusal,
  intentId?: string
): Reply {
  if (reason === "not_found")
    return apiError(404, "not_found", REFUSAL_TEXT.not_found)
  const refusal: GateApiError = {
    code: "batch_refused",
    reason,
    ...(intentId === undefined ? {} : { intentId }),
    message: REFUSAL_TEXT[reason],
  }
  return { status: reason === "signature" ? 403 : 409, body: refusal }
}

export const NO_STORE = { "cache-control": "no-store" } as const
