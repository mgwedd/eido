import { createDocsTool } from "./docs-tool"
import {
  createRegistry,
  type Registry,
  type ToolConfigTable,
  type ToolDefinition,
} from "./registry"
import { createMcpServer, type McpServer } from "./server"
import type { TurnPosture } from "./posture"
import type { ToolAuditSink } from "./audit"
import { createToolsTool, type ToolStatus } from "./tools-tool"

export { UNKNOWN_TOOL, TOOL_OUTCOMES } from "./audit"
export type { ToolAuditRow, ToolAuditSink, ToolOutcome } from "./audit"
export { createMcpClient, McpError } from "./client"
export type { McpClient, McpTransport } from "./client"
export { createDocsTool, NOT_DOCUMENTED } from "./docs-tool"
export { holdsFencedMaterial, isOffered } from "./posture"
export type { TurnPosture } from "./posture"
export { createRegistry, DEFAULTS_BY_KIND, FORBIDDEN_TOOLS } from "./registry"
export type {
  Approval,
  Proposal,
  Registry,
  ToolConfig,
  ToolConfigTable,
  ToolDefinition,
  ToolKind,
  ToolResult,
} from "./registry"
export { createMcpServer, PROTOCOL_VERSION } from "./server"
export type { McpServer, McpServerDeps } from "./server"
export type { ToolStatus } from "./tools-tool"

export interface SettingsToolkitDeps {
  /** The repo's `docs/` directory, read by the `docs` tool. */
  docsRoot: string
  /** Gate-backed and other tools, added to the two built-in read tools. */
  extraTools?: readonly ToolDefinition[]
  /** The owner's current limits; a tool missing from the table has its shipped default. */
  config: () => ToolConfigTable
  posture: () => TurnPosture
  audit: ToolAuditSink
}

export interface SettingsToolkit {
  registry: Registry
  server: McpServer
}

/** The settings toolkit: the built-in read tools (`docs`, `tools`) and any tools passed in, behind one MCP server. */
export function createSettingsToolkit(
  deps: SettingsToolkitDeps
): SettingsToolkit {
  // `tools` reports the server's view of the registry it belongs to, so it reads the server lazily.
  const view: { status: () => ToolStatus[] } = { status: () => [] }
  const registry = createRegistry([
    createDocsTool({ root: deps.docsRoot }),
    createToolsTool(() => view.status()),
    ...(deps.extraTools ?? []),
  ])
  const server = createMcpServer({
    registry,
    config: deps.config,
    posture: deps.posture,
    audit: deps.audit,
  })
  view.status = server.status
  return { registry, server }
}
