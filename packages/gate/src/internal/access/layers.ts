import type { DatabaseSync } from "node:sqlite"
import {
  accessRulesProblem,
  CLOSED_RULES,
  validateGateAccessValue,
} from "@eido/schemas"
import type { GateAccessRules, GateAccessValue } from "@eido/schemas"
import { ownerTable, OwnerTableUnverified } from "../owner-table"

// The owner's access rules as every decision in the gate reads them (ADR 0023). Whoever decides
// passes what this returns to `decide` from @eido/schemas; nothing else says who gets what.

export const ACCESS_TARGET = "access-rules"

export const accessTable = ownerTable<GateAccessValue | undefined>({
  target: ACCESS_TARGET,
  table: "approved_access_rules",
  action: "access.rules.changed",
  validate: validateGateAccessValue,
  problem: (value) =>
    value === undefined ? undefined : accessRulesProblem(value.rules),
  empty: undefined,
})

/**
 * The rules in force, widest first: what the owner signed, then what they closed since. Rules that
 * do not verify close everything outside the Mac.
 */
export function accessLayers(db: DatabaseSync): readonly GateAccessRules[] {
  try {
    const signed = accessTable.approved(db)
    return [signed?.rules ?? CLOSED_RULES]
  } catch (error) {
    if (error instanceof OwnerTableUnverified) return [CLOSED_RULES]
    throw error
  }
}
