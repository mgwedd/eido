import { validateGateAssistantAccess } from "@eido/schemas"
import type { GateAssistantAccess, ValidationResult } from "@eido/schemas"
import type { OwnerTableOptions } from "../owner-table"
import { ownerTable } from "../owner-table"

// The two signed settings that decided access before the access rules did (ADR 0023): the remote
// assistant's tool table and the per-kind permission overrides. Their rows stay, verified against
// their signatures as they always were, and are read only to derive the owner's first rules. No
// route writes them any more.

/** Per kind of change, whether the owner had it run or wait. */
export type OldPermissions = {
  version: number
  tiers: Readonly<Record<string, "auto" | "approval">>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function validatePermissions(value: unknown): ValidationResult<OldPermissions> {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== "version" && key !== "tiers") ||
    typeof value["version"] !== "number" ||
    !isRecord(value["tiers"])
  )
    return { ok: false, errors: ["not a permission table"] }
  const tiers: Record<string, "auto" | "approval"> = {}
  for (const [kind, tier] of Object.entries(value["tiers"])) {
    if (tier !== "auto" && tier !== "approval")
      return { ok: false, errors: ["not a tier"] }
    tiers[kind] = tier
  }
  return { ok: true, value: { version: value["version"], tiers } }
}

export const OLD_ASSISTANT_ACCESS: OwnerTableOptions<GateAssistantAccess> = {
  target: "assistant-access",
  table: "approved_assistant_access",
  action: "assistant.access.changed",
  hashName: "accessHash",
  validate: validateGateAssistantAccess,
  empty: { tools: [] },
}

export const OLD_PERMISSIONS: OwnerTableOptions<OldPermissions> = {
  target: "permissions",
  table: "approved_policy",
  action: "policy.changed",
  hashName: "policyHash",
  validate: validatePermissions,
  empty: { version: 1, tiers: {} },
}

/** The remote assistant's table as last signed. Throws when it does not verify. */
export const oldAssistantAccess = ownerTable(OLD_ASSISTANT_ACCESS).approved

/** The permission overrides as last signed. Throws when they do not verify. */
export const oldPermissions = ownerTable(OLD_PERMISSIONS).approved
