import { validateIntent } from "@eido/schemas"
import { grantedTools } from "../assistant/access"
import { isRemoteIntent } from "../intents"
import { intentTier } from "../policy"
import type { IntentKind } from "../policy"
import type { PhoneState } from "./types"

/** The assistant tool that proposes each kind a remote proposal may run without asking (ADR 0019). */
const TOOL_FOR_KIND: Partial<Record<IntentKind, string>> = {
  "things.add_todo": "propose_things_todo",
  "things.schedule_todo": "propose_things_schedule",
  "things.complete_todo": "propose_things_complete",
  "things.update_todo": "propose_things_update",
  "things.cancel_todo": "propose_things_cancel",
  "things.add_project": "propose_things_project",
}

/**
 * Whether a write that ran without asking would still do so under the owner's permissions now,
 * read the way `propose` read them. `off`: its connector is switched off, so the permissions say
 * nothing and it cannot run. Anything that cannot be read counts as `asks`.
 */
export function unaskedNow(
  state: PhoneState,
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
  const intent = checked.value
  const mode = isRemoteIntent(state.db, id)
    ? (grantedTools(state.db, state.assistantSurfaces ?? []).find(
        ({ tool }) => tool.name === TOOL_FOR_KIND[intent.kind]
      )?.approval ?? "each")
    : undefined
  const decision = intentTier(state.db, state.policy, intent, {
    assistantAuto: mode === "auto",
  })
  if (decision.tier === "forbidden" && decision.reason === "connector_disabled")
    return "off"
  return decision.tier === "auto" && mode !== "each" ? "auto" : "asks"
}
