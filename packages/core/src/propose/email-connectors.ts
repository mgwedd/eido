import type { GateConnectorHealth, Intent } from "@eido/schemas"
import type { KnownAccount } from "../connectors/accounts"
import { GMAIL_CONNECTOR } from "../connectors/gmail/routes"
import { CONNECTOR_NAME as PROTON_MANIFEST_NAME } from "../connectors/proton/manifest"

// The connectors that back `email.draft` and `email.send`, as the gate names them. With two of
// them enabled the gate cannot tell which one an unpinned email intent is for and refuses it
// (`ambiguous_operation`), so core pins the connector before the intent goes to the gate.

/** One mail connector the owner can send from: the gate's name for it and its label. */
export interface EmailConnectorChoice {
  connector: string
  label: string
}

const EMAIL_CONNECTORS: ReadonlySet<string> = new Set([
  GMAIL_CONNECTOR,
  PROTON_MANIFEST_NAME,
])

const EMAIL_KINDS: ReadonlySet<string> = new Set([
  "email.draft",
  "email.send",
] satisfies Intent["kind"][])

/** Whether the intent is written through a mail connector. */
export function isEmailKind(kind: string): boolean {
  return EMAIL_KINDS.has(kind)
}

/**
 * The mail connectors the owner has configured and not disconnected, one per connector, in the
 * order their accounts were first seen. A connector the gate reports as open is disconnected.
 */
export function emailConnectorChoices(
  accounts: readonly KnownAccount[],
  health: GateConnectorHealth["connectors"]
): EmailConnectorChoice[] {
  const open = new Set(
    health.filter((item) => item.health === "open").map((item) => item.name)
  )
  const byName = new Map<string, EmailConnectorChoice>()
  for (const { healthName, label } of accounts) {
    if (!EMAIL_CONNECTORS.has(healthName) || open.has(healthName)) continue
    if (!byName.has(healthName))
      byName.set(healthName, { connector: healthName, label })
  }
  return [...byName.values()]
}
