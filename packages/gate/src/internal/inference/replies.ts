import type { GateApiError } from "@eido/schemas"
import type { Reply } from "../http"
import type { FailureReason } from "./vendor-call"

// What the routes that reach a provider answer when nothing came of it (ADR 0012): a refusal, where
// the gate sent nothing, or a failure, where the provider did not answer. The words hold nothing of
// the question, an item, the reply or the key.

export type RefusalReason =
  | "not_a_model"
  | "not_open"
  | "sensitive"
  | "still_there"
  | "too_large"
  | "no_model"
  | "no_key"
  | "rate_limited"
  | "timeout"

type Words = { status: number; message: string }

const REFUSALS: Readonly<Record<RefusalReason, Words>> = {
  not_a_model: { status: 403, message: "eido cannot ask this reader anything" },
  not_open: {
    status: 403,
    message: "the owner's rules do not open every item to this reader",
  },
  sensitive: {
    status: 403,
    message: "the owner's rules keep a sensitive subject from this reader",
  },
  still_there: {
    status: 403,
    message: "a detail the owner hides could not be taken out",
  },
  too_large: { status: 413, message: "the items are too large for one call" },
  no_model: { status: 403, message: "no model is chosen for this provider" },
  no_key: { status: 403, message: "the gate holds no key for this provider" },
  rate_limited: {
    status: 429,
    message: "this was asked too often in the last hour, so try again later",
  },
  timeout: { status: 504, message: "the key could not be read in time" },
}

const FAILURES: Readonly<Record<FailureReason, Words>> = {
  vendor_error: {
    status: 502,
    message: "the provider did not answer correctly",
  },
  key_refused: { status: 502, message: "the provider refused your key" },
  timeout: { status: 504, message: "the provider did not answer in time" },
  invalid_reply: {
    status: 502,
    message: "the provider's reply was not in the expected shape",
  },
  not_open: {
    status: 403,
    message: "the owner's rules changed before it could be sent once more",
  },
}

const reply = (
  code: Extract<GateApiError["code"], "remote_refused" | "remote_failed">,
  reason: RefusalReason | FailureReason,
  { status, message }: Words
): Reply => {
  const body: GateApiError = { code, reason, message }
  return { status, body }
}

export const refusalReply = (reason: RefusalReason): Reply =>
  reply("remote_refused", reason, REFUSALS[reason])

export const failureReply = (reason: FailureReason): Reply =>
  reply("remote_failed", reason, FAILURES[reason])
