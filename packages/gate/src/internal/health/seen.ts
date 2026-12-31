import type { DatabaseSync } from "node:sqlite"
import type { InferenceVendor } from "@eido/schemas"
import { verifyChain } from "../audit"
import type { VerifyResult } from "../audit"
import type { PassFailure } from "../pass/reader"
import type { DriveFailure } from "../proton-drive/reader"
import type { AlertResult } from "../push-notify"

// What the gate has met since it started and nothing stores: how the last call to each outside
// thing went. The parts write here where it happens, so the doctor can say it without calling
// anyone. Fixed words and times only, never content, and gone with the process.

/** How the link to the relay stands; the same words as in the log. */
export type AssistantLinkState =
  | "starting"
  | "connected"
  | "no_token"
  | "token_unreadable"
  | "token_refused"
  | "relay_unreachable"

export type AssistantStatus = {
  state: AssistantLinkState
  /** When the assistant last asked for anything; absent when it never has. */
  lastCallAt?: number
}

/** How a model vendor answered the last call. */
export type VendorAnswer =
  "ok" | "key_refused" | "no_credit" | "no_such_model" | "failed"

export type DriveSeen = {
  outcome: DriveFailure | "ok"
  /** How often in a row it ended that way. */
  times: number
  /** The last listing left something out. */
  partly: boolean
}

export type Seen = {
  /** The remote assistant link's own state; absent while it is not set up or not started. */
  assistant?: () => AssistantStatus
  /** The last read of each signed Proton Drive folder, by the folder's id. */
  drive: Map<string, DriveSeen>
  /** Whether Proton Bridge showed another certificate than the pinned one when last asked. */
  bridgeCertificateChanged?: boolean
  /** The last read of each folder on this Mac that the owner picked, by its id. */
  folders: Map<string, "ok" | "moved" | "refused" | "no_answer">
  /** Whether Google ends a sign-in within a week, by `<connector>:<client>`. */
  googleEnds: Map<string, boolean>
  /** The last read of each vendor's key from the owner's password manager. */
  pass: Map<InferenceVendor, PassFailure | "ok" | "not_a_key">
  vendors: Map<InferenceVendor, VendorAnswer>
  /** Whether the owner's Headroom took the last call it was meant for. */
  headroom?: boolean
  /** What the last alert to the owner's devices came to. */
  alert?: AlertResult
  /** Whether Apple took the key of the last alert to the native app. */
  apnsKey?: boolean
  /** Whether the activity log was whole when it was last read from end to end, as at every start. */
  chain?: boolean
}

/** Reads the activity log from end to end and remembers whether it was whole. */
export function checkedChain(
  db: DatabaseSync,
  seen: Pick<Seen, "chain"> | undefined
): VerifyResult {
  const result = verifyChain(db)
  if (seen !== undefined) seen.chain = result.ok
  return result
}

export const createSeen = (): Seen => ({
  drive: new Map(),
  folders: new Map(),
  googleEnds: new Map(),
  pass: new Map(),
  vendors: new Map(),
})
