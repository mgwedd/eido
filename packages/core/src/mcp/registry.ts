import {
  FORBIDDEN_SETTINGS_TOOLS,
  type GateFileRootsRequest,
  type GateInferenceRoutes,
  type GateSettingsTools,
} from "@eido/schemas"

// The tool registry for the settings toolkit (#1163, ADR 0015). One list of typed tools, each with
// an `enabled` flag and an `approval` level. The registry only describes tools and their limits;
// no tool changes state on its own. A write tool returns a proposal the owner approves through the
// step-up flow or a signed ceremony, exactly as today.

/** How a change is approved: nothing, a fresh passkey elevation, or a per-action signed assertion. */
export type Approval = "none" | "step-up" | "signed"

/**
 * What a tool does.
 * - `read`: reads settings or docs; changes nothing.
 * - `reversible-write`: proposes a reversible change (UI and model preferences, stack settings that
 *   are not security-relevant), approved by step-up.
 * - `signed-prepare`: prepares a change that already needs a signed control ceremony; the change
 *   happens only when the owner signs with a passkey.
 */
export type ToolKind = "read" | "reversible-write" | "signed-prepare"

export interface ToolConfig {
  enabled: boolean
  approval: Approval
}

/**
 * The signed ceremony a proposal needs: the phone posts `payload` to `route` on its listener, and
 * the owner signs the returned challenge with a passkey. Core never posts it.
 */
export type Ceremony =
  | {
      purpose: "policy.set"
      target: "settings-tools"
      route: "/permissions/tools/prepare"
      payload: GateSettingsTools
    }
  | {
      purpose: "policy.set"
      target: "inference-routes"
      route: "/inference/routes/prepare"
      payload: GateInferenceRoutes
    }
  | {
      purpose: "policy.set"
      target: "file-roots"
      route: "/file-roots/prepare"
      payload: GateFileRootsRequest
    }
  | {
      purpose: "manifest.pin"
      target: string
      route: string
      payload: Record<string, never>
    }
  | {
      /** A first pin: the tool names the owner is shown, which the card holds the gate to. */
      purpose: "manifest.pin"
      target: string
      route: string
      payload: { operations: string[] }
    }

/** A proposed change shown to the owner: what changes, from what, to what. Never a secret. */
export interface Proposal {
  what: string
  from: string
  to: string
  /** Present when the change needs a signed ceremony. */
  ceremony?: Ceremony
}

/** The outcome of a tool: text for the model, or a proposal for the owner. */
export type ToolResult =
  | { type: "text"; text: string; data?: Record<string, unknown> }
  | { type: "proposal"; summary: string; proposal: Proposal }

export type ParsedArgs<T> =
  { ok: true; value: T } | { ok: false; reason: string }

export interface ToolDefinition<T = unknown> {
  /** The MCP tool name: lowercase words joined by `_`. */
  name: string
  kind: ToolKind
  /** Tells the model what the tool is for. Settings tools point at the `docs` tool. */
  description: string
  /** JSON Schema of the arguments, sent in `tools/list`. */
  inputSchema: Record<string, unknown>
  /** Checks the arguments field by field. The model's JSON is never cast. */
  parse: (args: unknown) => ParsedArgs<T>
  // Method syntax on purpose: a registry holds tools of different argument types, and method
  // parameters are compared bivariantly, which a property of function type is not.
  run(args: T): Promise<ToolResult>
}

/**
 * Capabilities the toolkit never offers, whatever the configuration says (ADR 0009: passkey
 * revocation and permission-override writes stay off the phone listener; invariants: no money
 * movement, no permanent deletes). `createRegistry` refuses a tool with one of these names.
 */
export const FORBIDDEN_TOOLS = FORBIDDEN_SETTINGS_TOOLS

export const TOOL_NAME = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/

/** The defaults by kind: reads are on with no approval, writes are on and need their approval. */
export const DEFAULTS_BY_KIND: Readonly<Record<ToolKind, ToolConfig>> = {
  read: { enabled: true, approval: "none" },
  "reversible-write": { enabled: true, approval: "step-up" },
  "signed-prepare": { enabled: true, approval: "signed" },
}

export type ToolConfigTable = Readonly<Record<string, ToolConfig>>

export interface Registry {
  tools: readonly ToolDefinition[]
  get: (name: string) => ToolDefinition | undefined
  /** The shipped limits for every tool. */
  defaults: () => ToolConfigTable
}

export const APPROVAL_RANK: Readonly<Record<Approval, number>> = {
  none: 0,
  "step-up": 1,
  signed: 2,
}

/**
 * A tool's limits under the owner's table. A tool missing from the table has its shipped default.
 * The table can turn a tool off or ask for a stronger approval, never a weaker one than its kind
 * ships with: a change that needs a signed ceremony always needs it.
 */
export function effectiveConfig(
  tool: Pick<ToolDefinition, "kind" | "name">,
  table: ToolConfigTable
): ToolConfig {
  const floor = DEFAULTS_BY_KIND[tool.kind]
  const set = Object.hasOwn(table, tool.name) ? table[tool.name] : undefined
  if (set === undefined) return { ...floor }
  return {
    enabled: set.enabled,
    approval:
      APPROVAL_RANK[set.approval] >= APPROVAL_RANK[floor.approval]
        ? set.approval
        : floor.approval,
  }
}

function isForbidden(name: string): boolean {
  return FORBIDDEN_TOOLS.some((forbidden) => forbidden === name)
}

export function createRegistry(tools: readonly ToolDefinition[]): Registry {
  const seen = new Set<string>()
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name))
      throw new Error(`tool name "${tool.name}" is not lowercase words with _`)
    if (isForbidden(tool.name))
      throw new Error(`tool "${tool.name}" is never offered`)
    if (seen.has(tool.name)) throw new Error(`tool "${tool.name}" is twice`)
    seen.add(tool.name)
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return {
    tools,
    get: (name) => byName.get(name),
    defaults: () =>
      Object.fromEntries(
        tools.map((tool) => [tool.name, { ...DEFAULTS_BY_KIND[tool.kind] }])
      ),
  }
}
