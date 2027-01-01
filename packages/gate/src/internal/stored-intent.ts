import { validateIntent } from "@eido/schemas"
import type { Intent } from "@eido/schemas"
import { hashCanonicalString } from "./canonical"

// A stored payload can be altered by whoever can write the database file, and an altered row stays
// in the history for good. What reads many of them, or takes one for the owner's word, reads it
// here: an altered row vouches for nothing, and one that is not JSON stops nothing else. Where
// leaving a row out would let something go, the reader has to ask instead (`email-rules.ts`).

/** Whether a stored payload is still the text its hash was taken of. */
export const isIntact = (json: unknown, hash: unknown): json is string =>
  typeof json === "string" && hashCanonicalString(json) === hash

/** The intent a stored text holds, altered or not; undefined when it holds none. */
export function intentIn(json: unknown): Intent | undefined {
  if (typeof json !== "string") return undefined
  try {
    const checked = validateIntent(JSON.parse(json))
    return checked.ok ? checked.value : undefined
  } catch {
    return undefined
  }
}

/** The intent in a row's `payload_json`, or undefined when its text no longer matches `payload_hash`. */
export function intactIntent(row: Record<string, unknown>): Intent | undefined {
  const json = row["payload_json"]
  return isIntact(json, row["payload_hash"]) ? intentIn(json) : undefined
}
