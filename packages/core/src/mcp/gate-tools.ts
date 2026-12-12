import type { SettingsClient } from "@eido/gate"
import type { GateSettingsTools } from "@eido/schemas"
import type { ToolAuditSink } from "./audit"
import {
  APPROVAL_RANK,
  DEFAULTS_BY_KIND,
  FORBIDDEN_TOOLS,
  effectiveConfig,
  type Approval,
  type ParsedArgs,
  type ToolConfig,
  type ToolConfigTable,
  type ToolResult,
  type ToolDefinition,
  type ToolKind,
} from "./registry"

// The settings tools that read through the gate (#1163, ADR 0015). Each reads the gate's
// content-free data-plane routes and nothing else: no tool here writes. A prepare tool returns a
// proposal that names the signed ceremony the phone runs; core never calls a prepare route itself,
// because a fresh preparation would supersede a card the owner has open.

/** What core reads from the gate: the settings view and the signed tool limits. */
export type SettingsReader = Pick<SettingsClient, "view" | "tools">

/** The owner's signed tool limits as a table; an empty list means the shipped defaults. */
export function signedToolConfig(
  client: Pick<SettingsClient, "tools">
): () => Promise<ToolConfigTable> {
  return async () => {
    const { tools } = await client.tools()
    return Object.fromEntries(
      tools.map((limit) => [
        limit.name,
        { enabled: limit.enabled, approval: limit.approval },
      ])
    )
  }
}

/** The audit sink that appends each row through the gate. A rejection fails the call closed. */
export function gateToolAudit(
  client: Pick<SettingsClient, "recordToolCall">
): ToolAuditSink {
  return async (row) => {
    await client.recordToolCall({
      tool: row.tool,
      outcome: row.outcome,
      requestId: row.requestId,
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function onlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

export const SETTINGS_AREAS = [
  "connectors",
  "permissions",
  "devices",
  "push",
  "tools",
] as const
export type SettingsArea = (typeof SETTINGS_AREAS)[number]

function isArea(value: unknown): value is SettingsArea {
  return SETTINGS_AREAS.some((area) => area === value)
}

/** `settings_read`: one area of the gate's content-free settings view. */
export function createSettingsReadTool(
  gate: Pick<SettingsReader, "view">
): ToolDefinition<{ area: SettingsArea }> {
  return {
    name: "settings_read",
    kind: "read",
    description:
      "Read one area of the owner's settings as the gate reports it: connectors (state, health, manifest drift, and reviewed manifests not yet pinned), permissions (the tier of each action kind), devices (enrolled passkeys and device keys), push (how many phones receive alerts) or tools (the signed tool limits). Carries no accounts, credentials or message content. Use the docs tool to explain a setting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["area"],
      properties: { area: { type: "string", enum: [...SETTINGS_AREAS] } },
    },
    parse: (args) =>
      isRecord(args) && onlyKeys(args, ["area"]) && isArea(args.area)
        ? { ok: true, value: { area: args.area } }
        : {
            ok: false,
            reason: `area must be one of ${SETTINGS_AREAS.join(", ")}`,
          },
    run: async ({ area }) => {
      const view = await gate.view()
      const value =
        area === "push"
          ? { pushSubscriptions: view.pushSubscriptions }
          : area === "connectors"
            ? {
                connectors: view.connectors,
                ...(view.unpinned === undefined
                  ? {}
                  : { unpinned: view.unpinned }),
              }
            : { [area]: view[area] }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `stack_settings_read`: which stack settings are set, read through the gate (`GET /settings/stack`).
 * A value is shown only for a port, a flag, a count, a time of day or one of a few words; a path,
 * host, address, id or configuration is reported as set or unset. Nothing here changes a setting.
 */
export function createStackSettingsReadTool(
  gate: Pick<SettingsClient, "stack">
): ToolDefinition<Record<string, never>> {
  return {
    name: "stack_settings_read",
    kind: "read",
    description:
      "Read which of the stack's settings are set, from the stack's settings file: each name with whether it is set, and the value only for a port, a flag, a count, a time of day or one of a few fixed words. Carries no paths, hosts, accounts, keys or secrets. Stack settings are changed on the Mac, not here. Use the docs tool to explain a setting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { file, settings } = await gate.stack()
      const value = { file, settings }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `model_profiles_read`: the local model profiles the stack knows, by id, size and disk check, and
 * which one is active. The gate drops the model name of a profile the owner added, and reports no
 * path, URL, file name or hash. Which models answer which task kinds, and whether one is local or
 * remote, is `inference_routes_read`.
 */
export function createModelProfilesReadTool(
  gate: Pick<SettingsClient, "models">
): ToolDefinition<Record<string, never>> {
  return {
    name: "model_profiles_read",
    kind: "read",
    description:
      "Read the local model profiles: each one's id, size, whether its file is on disk at the right size, whether it passed the template check, whether it ships with Eido or was added, and which is active. Carries no paths or links. Models are switched on the Mac, not here. Use inference_routes_read for which model answers which task, and the docs tool to explain a profile.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { active, profiles } = await gate.models()
      const value = { active, profiles }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `inference_capabilities_read`: what the owner may route off the Mac. The kinds on the gate's
 * remote-eligible list, the vendors it can call, whether each vendor has a key (never the key) and
 * the list limits. Every other kind stays on the local model.
 */
export function createInferenceCapabilitiesReadTool(
  gate: Pick<SettingsClient, "inferenceCapabilities">
): ToolDefinition<Record<string, never>> {
  return {
    name: "inference_capabilities_read",
    kind: "read",
    description:
      "Read what may be routed to a remote model: the task kinds allowed to leave the Mac, the vendors the gate can call, whether each vendor has a key set (never the key), and the most buckets and escalation steps a list may hold. Every other task kind stays on the local model. Use inference_routes_read for the owner's current routing and the docs tool to explain remote models.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const capabilities = await gate.inferenceCapabilities()
      const value = {
        remoteEligibleKinds: capabilities.remoteEligibleKinds,
        vendors: capabilities.vendors,
        keys: capabilities.keys,
        maxBuckets: capabilities.maxBuckets,
        maxEscalationSteps: capabilities.maxEscalationSteps,
      }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `stack_settings_read`: which stack settings are set, read through the gate (`GET /settings/stack`).
 * A value is shown only for a port, a flag, a count, a time of day or one of a few words; a path,
 * host, address, id or configuration is reported as set or unset. Nothing here changes a setting.
 */
export function createStackSettingsReadTool(
  gate: Pick<SettingsClient, "stack">
): ToolDefinition<Record<string, never>> {
  return {
    name: "stack_settings_read",
    kind: "read",
    description:
      "Read which of the stack's settings are set, from the stack's settings file: each name with whether it is set, and the value only for a port, a flag, a count, a time of day or one of a few fixed words. Carries no paths, hosts, accounts, keys or secrets. Stack settings are changed on the Mac, not here. Use the docs tool to explain a setting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { file, settings } = await gate.stack()
      const value = { file, settings }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `model_profiles_read`: the local model profiles the stack knows, by id, size and disk check, and
 * which one is active. The gate drops the model name of a profile the owner added, and reports no
 * path, URL, file name or hash. Which models answer which task kinds, and whether one is local or
 * remote, is `inference_routes_read`.
 */
export function createModelProfilesReadTool(
  gate: Pick<SettingsClient, "models">
): ToolDefinition<Record<string, never>> {
  return {
    name: "model_profiles_read",
    kind: "read",
    description:
      "Read the local model profiles: each one's id, size, whether its file is on disk at the right size, whether it passed the template check, whether it ships with Eido or was added, and which is active. Carries no paths or links. Models are switched on the Mac, not here. Use inference_routes_read for which model answers which task, and the docs tool to explain a profile.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const { active, profiles } = await gate.models()
      const value = { active, profiles }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

/**
 * `inference_capabilities_read`: what the owner may route off the Mac. The kinds on the gate's
 * remote-eligible list, the vendors it can call, whether each vendor has a key (never the key) and
 * the list limits. Every other kind stays on the local model.
 */
export function createInferenceCapabilitiesReadTool(
  gate: Pick<SettingsClient, "inferenceCapabilities">
): ToolDefinition<Record<string, never>> {
  return {
    name: "inference_capabilities_read",
    kind: "read",
    description:
      "Read what may be routed to a remote model: the task kinds allowed to leave the Mac, the vendors the gate can call, whether each vendor has a key set (never the key), and the most buckets and escalation steps a list may hold. Every other task kind stays on the local model. Use inference_routes_read for the owner's current routing and the docs tool to explain remote models.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    parse: (args) =>
      args === undefined || (isRecord(args) && Object.keys(args).length === 0)
        ? { ok: true, value: {} }
        : { ok: false, reason: "takes no arguments" },
    run: async () => {
      const capabilities = await gate.inferenceCapabilities()
      const value = {
        remoteEligibleKinds: capabilities.remoteEligibleKinds,
        vendors: capabilities.vendors,
        keys: capabilities.keys,
        maxBuckets: capabilities.maxBuckets,
        maxEscalationSteps: capabilities.maxEscalationSteps,
      }
      return { type: "text", text: JSON.stringify(value), data: value }
    },
  }
}

export interface ToolLimitChange {
  tool: string
  kind: ToolKind
  enabled: boolean
  approval: Approval
}

const APPROVALS: readonly Approval[] = ["none", "step-up", "signed"]

function isApproval(value: unknown): value is Approval {
  return APPROVALS.some((approval) => approval === value)
}

function describeConfig(config: ToolConfig): string {
  return `${config.enabled ? "enabled" : "disabled"}, approval ${config.approval}`
}

/**
 * `tool_limit_prepare`: proposes a new signed tool-limit table. The change lands only when the
 * owner signs the `policy.set` ceremony on the phone. A forbidden or unknown tool, or an approval
 * weaker than the tool's kind ships with, is refused before anything is read.
 */
export function createToolLimitPrepareTool(deps: {
  gate: Pick<SettingsReader, "tools">
  /** The kind of each registered tool, read when a call is parsed. */
  kinds: () => ReadonlyMap<string, ToolKind>
}): ToolDefinition<ToolLimitChange> {
  const parse = (args: unknown): ParsedArgs<ToolLimitChange> => {
    if (
      !isRecord(args) ||
      !onlyKeys(args, ["tool", "enabled", "approval"]) ||
      typeof args.tool !== "string" ||
      typeof args.enabled !== "boolean" ||
      !isApproval(args.approval)
    )
      return {
        ok: false,
        reason:
          "needs tool (a tool name), enabled (true or false) and approval (none, step-up or signed)",
      }
    const tool = args.tool
    if (FORBIDDEN_TOOLS.some((forbidden) => forbidden === tool))
      return { ok: false, reason: "that capability is never offered" }
    const kind = deps.kinds().get(tool)
    if (kind === undefined)
      return { ok: false, reason: "no tool has that name" }
    const floor = DEFAULTS_BY_KIND[kind].approval
    if (APPROVAL_RANK[args.approval] < APPROVAL_RANK[floor])
      return {
        ok: false,
        reason: `a ${kind} tool needs at least approval ${floor}`,
      }
    return {
      ok: true,
      value: { tool, kind, enabled: args.enabled, approval: args.approval },
    }
  }
  return {
    name: "tool_limit_prepare",
    kind: "signed-prepare",
    description:
      "Propose turning a settings tool on or off, or changing how its changes are approved. Nothing changes until the owner signs the change with a passkey on the phone. Use the tools tool first to see the current limits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["tool", "enabled", "approval"],
      properties: {
        tool: { type: "string" },
        enabled: { type: "boolean" },
        approval: { type: "string", enum: [...APPROVALS] },
      },
    },
    parse,
    run: async (change) => {
      const signed = await deps.gate.tools()
      const table = Object.fromEntries(
        signed.tools.map((limit) => [limit.name, limit])
      )
      const current = effectiveConfig(
        { name: change.tool, kind: change.kind },
        table
      )
      const next: ToolConfig = {
        enabled: change.enabled,
        approval: change.approval,
      }
      if (
        current.enabled === next.enabled &&
        current.approval === next.approval
      )
        return {
          type: "text",
          text: `${change.tool} is already ${describeConfig(current)}`,
        }
      const payload: GateSettingsTools = {
        tools: [
          ...signed.tools.filter((limit) => limit.name !== change.tool),
          { name: change.tool, ...next },
        ],
      }
      return {
        type: "proposal",
        summary: `Set ${change.tool} to ${describeConfig(next)}. Sign on the phone to apply.`,
        proposal: {
          what: `tool ${change.tool}`,
          from: describeConfig(current),
          to: describeConfig(next),
          ceremony: {
            purpose: "policy.set",
            target: "settings-tools",
            route: "/permissions/tools/prepare",
            payload,
          },
        },
      }
    },
  }
}

/**
 * `connector_pin_prepare`: proposes re-pinning a connector that manifest drift turned off, or
 * the first pin of a reviewed manifest the owner placed on the Mac for a connector never pinned.
 * Only names the gate's view lists can be proposed. The owner reviews the tools and signs the
 * `manifest.pin` ceremony on this device; core never calls the gate's prepare or complete routes.
 */
export function createConnectorPinPrepareTool(
  gate: Pick<SettingsReader, "view">
): ToolDefinition<{ connector: string }> {
  return {
    name: "connector_pin_prepare",
    kind: "signed-prepare",
    description:
      "Propose re-pinning a connector that was turned off because its tool manifest changed, or pinning the reviewed manifest of a connector that was never pinned. The owner reviews the tools and signs on their device; nothing changes before that. Use settings_read with area connectors to find one: a connector with drift, or an entry under unpinned.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["connector"],
      properties: {
        connector: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    parse: (args) =>
      isRecord(args) &&
      onlyKeys(args, ["connector"]) &&
      typeof args.connector === "string" &&
      args.connector.length > 0 &&
      args.connector.length <= 64
        ? { ok: true, value: { connector: args.connector } }
        : { ok: false, reason: "connector must be a connector name" },
    run: async ({ connector }): Promise<ToolResult> => {
      const view = await gate.view()
      const found = view.connectors.find((entry) => entry.name === connector)
      if (found === undefined) {
        const unpinned = view.unpinned?.find(
          (entry) => entry.name === connector
        )
        if (unpinned === undefined)
          return {
            type: "text",
            text: `no connector or reviewed manifest is named ${connector}`,
          }
        const tools = unpinned.operations.length
        return {
          type: "proposal",
          summary: `Pin ${connector}'s reviewed manifest (${tools} tools). Review and sign on your device to turn it on.`,
          proposal: {
            what: `connector ${connector} manifest`,
            from: "not pinned",
            to: `reviewed manifest (${tools} tools), connector on`,
            ceremony: {
              purpose: "manifest.pin",
              target: connector,
              route: `/connector-settings/${encodeURIComponent(connector)}/pin`,
              payload: { operations: unpinned.operations },
            },
          },
        }
      }
      if (found.drift === undefined)
        return {
          type: "text",
          text: `${connector} has no manifest drift to re-pin`,
        }
      const added = found.drift.added.length
      const removed = found.drift.removed.length
      return {
        type: "proposal",
        summary: `Re-pin ${connector}'s tool manifest (${added} added, ${removed} removed). Review and sign on the phone to turn it back on.`,
        proposal: {
          what: `connector ${connector} manifest`,
          from: "pinned manifest, connector off",
          to: `current manifest (${added} added, ${removed} removed), connector on`,
          ceremony: {
            purpose: "manifest.pin",
            target: connector,
            route: `/connector-settings/${encodeURIComponent(connector)}/repin`,
            payload: {},
          },
        },
      }
    },
  }
}
