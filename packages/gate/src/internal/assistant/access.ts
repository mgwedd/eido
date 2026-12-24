import type { DatabaseSync } from "node:sqlite"
import type {
  AssistantSurface,
  GateAssistantAccess,
  GateAssistantEmailRules,
} from "@eido/schemas"
import { oldAssistantAccess } from "../access/old-settings"
import { ASSISTANT_TOOLS } from "./tools"
import type { AssistantTool, ProposalApproval } from "./tools"

// Which tools the remote assistant was offered under the table the owner signed before the access
// rules (ADR 0019). Nothing writes that table any more; the access rules (ADR 0023) replace it.
// A tool the table does not name keeps its default, which follows its sensitivity. A stored table
// that fails verification is never trusted: only the status tools are left.

/** One tool as the connector offers it now. */
export type ToolGrant = {
  tool: AssistantTool
  approval: ProposalApproval
  /** The signed rules, only with `rules`. */
  emailRules?: GateAssistantEmailRules
}

/** Whether the tool is on when the signed table does not name it. */
export function defaultEnabled(tool: AssistantTool): boolean {
  return tool.sensitivity === "low"
}

/** The connectors that are on now: pinned and enabled. A never-pinned connector has no row. */
function connectorsOn(db: DatabaseSync): ReadonlySet<string> {
  return new Set(
    db
      .prepare("SELECT name FROM connectors WHERE enabled = 1")
      .all()
      .map((row) => String(row["name"]))
  )
}

/**
 * The tools the connector offers right now, in catalogue order, with their approval mode. A tool
 * the table turns on is still left out while its own eido connector is off, so a remote client is
 * never offered a tool whose every call would fail; it appears once the connector is on, and the
 * agent's fingerprint check announces the change.
 */
export function grantedTools(
  db: DatabaseSync,
  /** EIDO_ASSISTANT_SURFACES: the most the table can turn on. */
  ceiling: readonly AssistantSurface[],
  tools: readonly AssistantTool[] = ASSISTANT_TOOLS
): readonly ToolGrant[] {
  let table: GateAssistantAccess | undefined
  try {
    table = oldAssistantAccess(db)
  } catch {
    table = undefined
  }
  const on = connectorsOn(db)
  return tools.flatMap((tool): ToolGrant[] => {
    const signed = table?.tools.find((entry) => entry.name === tool.name)
    const allowed =
      table === undefined
        ? tool.surface === "status"
        : (signed?.enabled ?? defaultEnabled(tool))
    const connected =
      tool.connector === undefined ||
      [tool.connector].flat().some((name) => on.has(name))
    if (!allowed || !connected || !ceiling.includes(tool.surface)) return []
    const approval = tool.readOnly ? "each" : (signed?.approval ?? "each")
    return [
      {
        tool,
        approval,
        ...(approval === "rules" && table?.email !== undefined
          ? { emailRules: table.email }
          : {}),
      },
    ]
  })
}
