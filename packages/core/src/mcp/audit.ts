// The audit row of a tool call (#1163, ADR 0015). It names the tool, the outcome and the request
// id, and nothing else: no arguments, no values, no secrets, no model text. The sink is injected;
// the gate's audit route is the one that appends, and the log stays append-only.

export const TOOL_OUTCOMES = [
  "ok",
  "proposed",
  "refused",
  "invalid",
  "error",
] as const
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number]

/** The tool name recorded for a call to a name the registry does not have. The model's string is not logged. */
export const UNKNOWN_TOOL = "unknown"

export interface ToolAuditRow {
  tool: string
  outcome: ToolOutcome
  requestId: string
}

export type ToolAuditSink = (row: ToolAuditRow) => void | Promise<void>
