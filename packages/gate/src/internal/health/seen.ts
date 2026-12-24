import type { InferenceVendor } from "@eido/schemas"
import type { AssistantStatus } from "../assistant/agent"
import type { VerifyResult } from "../audit"
import type { PassFailure } from "../pass/pass-cli"
import type { DriveFailure } from "../proton-drive/reader"
import type { AlertResult } from "../push-notify"

// What the gate has met since it started and nothing stores: how the last call to each outside
// thing went. The parts write here where it happens, so the doctor can say it without calling
// anyone. Fixed words and times only, never content, and gone with the process.

/** How a model vendor answered the last call. */
export type VendorAnswer = "ok" | "key_refused" | "no_credit" | "failed"

export type Seen = {
  /** The remote assistant link's own state; absent while it is not set up or not started. */
  assistant?: () => AssistantStatus
  /** The last read of each signed Proton Drive folder, by the folder's id. */
  drive: Map<string, DriveFailure | "ok">
  /** The last read of a key from Proton Pass. */
  pass?: PassFailure | "ok" | "not_a_key"
  vendors: Map<InferenceVendor, VendorAnswer>
  /** What the last alert to the owner's devices came to. */
  alert?: AlertResult
  /** The last full check of the activity log; one runs at start. */
  chain?: VerifyResult["ok"]
}

export const createSeen = (): Seen => ({ drive: new Map(), vendors: new Map() })
