import type { DatabaseSync } from "node:sqlite"
import {
  FORBIDDEN_SETTINGS_TOOLS,
  validateGateSettingsTools,
} from "@eido/schemas"
import type { GateSettingsTools } from "@eido/schemas"
import type { ControlAuthorization } from "./control-approvals"
import { ownerTable } from "./owner-table"

// The owner-signed limits of the settings toolkit (ADR 0015): per tool, enabled and the approval
// a proposal needs. Neither core nor the model can loosen a limit: an unsigned, replayed, tampered
// or superseded table is never served. No stored table is an empty one, and every tool keeps its
// shipped default. Tightening a limit needs no signature (ADR 0023).

export const SETTINGS_TOOLS_TARGET = "settings-tools"

type Limit = GateSettingsTools["tools"][number]
const STRICTNESS: Readonly<Record<Limit["approval"], number>> = {
  none: 0,
  "step-up": 1,
  signed: 2,
}

function problem({ tools }: GateSettingsTools): string | undefined {
  const names = tools.map((tool) => tool.name)
  if (new Set(names).size !== names.length) return "a tool is listed twice"
  const forbidden: readonly string[] = FORBIDDEN_SETTINGS_TOOLS
  return names.some((name) => forbidden.includes(name))
    ? "a tool that is never offered is named"
    : undefined
}

/**
 * Every limit the owner set is still there and no looser, and what is new only turns a tool off.
 * The gate does not know a tool's shipped default, so a limit left out, or a new one on a tool that
 * stays on, may loosen it.
 */
function narrower(before: GateSettingsTools, after: GateSettingsTools) {
  const limit = (table: GateSettingsTools, name: string) =>
    table.tools.find((tool) => tool.name === name)
  return (
    before.tools.every((tool) => limit(after, tool.name) !== undefined) &&
    after.tools.every((tool) => {
      const was = limit(before, tool.name)
      return (
        !tool.enabled ||
        (was?.enabled === true &&
          STRICTNESS[tool.approval] >= STRICTNESS[was.approval])
      )
    })
  )
}

export const settingsTools = ownerTable<GateSettingsTools>({
  target: SETTINGS_TOOLS_TARGET,
  table: "approved_settings_tools",
  action: "settings.tools.changed",
  name: "tool limits",
  hashName: "toolsHash",
  validate: validateGateSettingsTools,
  problem,
  narrower,
  empty: { tools: [] },
})

/** Prepares the signed ceremony over exactly this table; the table is the whole replacement. */
export const prepareSettingsTools = settingsTools.prepare

/** Replaces the stored table only inside a verified, single-use owner approval of this exact table. */
export function setSettingsTools(
  db: DatabaseSync,
  value: unknown,
  authorization?: ControlAuthorization
): void {
  settingsTools.set(db, value, authorization)
}

/** The table in force, verified on every call. Throws when it does not verify. */
export const approvedSettingsTools = settingsTools.approved
