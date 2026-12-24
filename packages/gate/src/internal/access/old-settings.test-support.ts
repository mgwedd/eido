import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantAccess } from "@eido/schemas"
import type { OwnerTableOptions } from "../owner-table"
import { ownerTable } from "../owner-table"
import { controlAuthorization } from "../test-fixtures"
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
