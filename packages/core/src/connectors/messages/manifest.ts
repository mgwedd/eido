import type { ConnectorManifest } from "@eido/schemas"
import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import { MESSAGES_CONNECTOR } from "./sync"

/** Both processes use the reviewed contract; the gate never imports core code. */
export function messagesManifest(): ConnectorManifest {
  const checked = validateConnectorManifest(
    REVIEWED_MANIFESTS[MESSAGES_CONNECTOR]
  )
  if (!checked.ok) throw new Error("the reviewed Messages manifest is invalid")
  return checked.value
}
