import type { Approval, ParsedArgs, ToolDefinition, ToolKind } from "./registry"
import { FORBIDDEN_TOOLS } from "./registry"

/** One tool as the owner has it set: its limits, and whether the model is offered it this turn. */
export interface ToolStatus {
  name: string
  kind: ToolKind
  enabled: boolean
  approval: Approval
  offered: boolean
}

// The `tools` read tool: what the toolkit can do and how it is limited, so Ask can answer "what can
// you change for me" and explain why something is off. Reads the table; changes nothing.
export function createToolsTool(
  status: () => Promise<readonly ToolStatus[]>
): ToolDefinition<Record<string, never>> {
  return {
    name: "tools",
    kind: "read",
    description:
      "List the settings tools, each with its kind, whether it is enabled, how a change is approved (none, step-up or signed) and whether it is offered in this turn, plus the capabilities that are never offered. Use the docs tool to explain what a setting does.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args: unknown): ParsedArgs<Record<string, never>> =>
      typeof args === "object" &&
      args !== null &&
      !Array.isArray(args) &&
      Object.keys(args).length === 0
        ? { ok: true, value: {} }
        : { ok: false, reason: "this tool takes no arguments" },
    run: async () => {
      const tools = await status()
      const lines = tools.map(
        (t) =>
          `${t.name}: ${t.kind}, ${t.enabled ? "enabled" : "disabled"}, approval ${t.approval}${t.enabled && !t.offered ? ", not offered in this turn" : ""}`
      )
      return {
        type: "text",
        text: `${lines.join("\n")}\nnever offered: ${FORBIDDEN_TOOLS.join(", ")}`,
        data: { tools, neverOffered: [...FORBIDDEN_TOOLS] },
      }
    },
  }
}
