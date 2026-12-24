import { validateIntent } from "@eido/schemas"
import { partyOf } from "../intents"
import { intentTier } from "../policy"
import type { PhoneState } from "./types"

/**
 * Whether a write that ran without asking would still do so under the owner's rules now, read the
 * way `propose` read them. `off`: its connector is switched off, so the rules say nothing and it
 * cannot run. Anything that cannot be read counts as `asks`.
 */
export function unaskedNow(
  state: Pick<PhoneState, "db" | "policy">,
  id: string,
  payloadJson: string
): "auto" | "asks" | "off" {
  let raw: unknown
  try {
    raw = JSON.parse(payloadJson)
  } catch {
    return "asks"
  }
  const checked = validateIntent(raw)
  if (!checked.ok) return "asks"
  const decision = intentTier(
    state.db,
    state.policy,
    checked.value,
    partyOf(state.db, id)
  )
  if (decision.tier === "forbidden" && decision.reason === "connector_disabled")
    return "off"
  return decision.tier === "auto" ? "auto" : "asks"
}
