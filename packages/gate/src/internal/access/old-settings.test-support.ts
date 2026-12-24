import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantAccess } from "@eido/schemas"
import { recipientDomains } from "../assistant/email-rules"
import { propose, transition } from "../intents"
import type { OwnerTableOptions } from "../owner-table"
import { ownerTable } from "../owner-table"
import { controlAuthorization, passkeyApprover, sample } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { OLD_ASSISTANT_ACCESS, OLD_PERMISSIONS } from "./old-settings"
import type { OldPermissions } from "./old-settings"

// Signs the settings an owner had before the access rules, the way the gate stored them then. The
// gate itself no longer writes them.

function sign<T>(
  db: DatabaseSync,
  options: OwnerTableOptions<T>,
  value: unknown
): void {
  const table = ownerTable(options)
  const authorization = controlAuthorization(db, table.prepare(db, value))
  try {
    table.set(db, value, authorization)
  } finally {
    db.prepare("DELETE FROM credentials WHERE credential_id = ?").run(
      authorization.credentialId
    )
  }
}

export const signedAssistantAccess = (
  db: DatabaseSync,
  table: GateAssistantAccess
): void => sign(db, OLD_ASSISTANT_ACCESS, table)

export const signedPermissions = (
  db: DatabaseSync,
  table: OldPermissions
): void => sign(db, OLD_PERMISSIONS, table)

/**
 * The owner approved an email to each address with their passkey, and it was sent. Leaves the
 * assistant's table as one that says nothing, so sign that after.
 */
export function wroteTo(s: Setup, addresses: readonly string[]): void {
  const approve = passkeyApprover(s.db)
  signedAssistantAccess(s.db, {
    tools: [{ name: "propose_email", enabled: true, approval: "each" }],
  })
  for (const address of addresses) {
    const email = sample("email.send", { to: [address], subject: address })
    if (email.kind !== "email.send") throw new Error("not an email")
    const result = propose(s.db, s.policy, {
      intent: {
        ...email,
        recipientDomains: recipientDomains(s.db, email.args),
      },
      origin: "task",
      party: "claude",
    })
    if (!result.ok) throw new Error(result.code)
    approve(result.intentId)
    transition(s.db, result.intentId, "executed", "executor")
  }
  signedAssistantAccess(s.db, { tools: [] })
}
