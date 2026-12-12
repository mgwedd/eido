import type { SettingsClient } from "@eido/gate"
import { createDocsTool } from "./docs-tool"
import {
  createConnectorPinPrepareTool,
  createSettingsReadTool,
  createInferenceCapabilitiesReadTool,
  createModelProfilesReadTool,
  createStackSettingsReadTool,
  createToolLimitPrepareTool,
  gateToolAudit,
  signedToolConfig,
} from "./gate-tools"
import {
  createFileRootPrepareTool,
  createFileRootsReadTool,
  createInferenceRoutePrepareTool,
  createInferenceRoutesReadTool,
  type FileRootsReader,
  type InferenceRoutesReader,
} from "./route-tools"
import {
  createRegistry,
  type Registry,
  type ToolConfigTable,
  type ToolDefinition,
  type ToolKind,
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
export {
  createConnectorPinPrepareTool,
  createSettingsReadTool,
  createInferenceCapabilitiesReadTool,
  createModelProfilesReadTool,
  createStackSettingsReadTool,
  createToolLimitPrepareTool,
  gateToolAudit,
  SETTINGS_AREAS,
  signedToolConfig,
} from "./gate-tools"
export type {
  SettingsArea,
  SettingsReader,
  ToolLimitChange,
} from "./gate-tools"
export {
  createFileRootPrepareTool,
  createFileRootsReadTool,
  createInferenceRoutePrepareTool,
  createInferenceRoutesReadTool,
  DEFAULT_TRASH_DIR,
  movedRoutes,
} from "./route-tools"
export type {
  FileRootChange,
  FileRootsReader,
  InferenceRoutesReader,
  RouteChange,
} from "./route-tools"
export { createRegistry, DEFAULTS_BY_KIND, FORBIDDEN_TOOLS } from "./registry"
export type {
  Approval,
  Ceremony,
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
  config: () => ToolConfigTable | Promise<ToolConfigTable>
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
  const view: { status: () => Promise<ToolStatus[]> } = {
    status: () => Promise.resolve([]),
  }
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

export interface GateSettingsToolkitDeps {
  docsRoot: string
  /** The gate's data-plane settings routes: the only state these tools read. */
  gate: SettingsClient
  /** The gate's data-plane inference routes read: the signed bucket list, no keys. */
  inference: InferenceRoutesReader
  /** The gate's data-plane file roots read: the signed allowed folders, no file content. */
  files: FileRootsReader
  posture: () => TurnPosture
}

/**
 * The settings toolkit wired to the gate: limits come from the owner's signed table (the shipped
 * defaults when none is signed, every tool but the reads off when it cannot be read), every call
 * is audited through the gate and fails closed when the row is not written, and the gate tools
 * read the content-free settings view, inference routes and allowed folders.
 */
export function createGateSettingsToolkit(
  deps: GateSettingsToolkitDeps
): SettingsToolkit {
  const kinds = new Map<string, ToolKind>()
  const toolkit = createSettingsToolkit({
    docsRoot: deps.docsRoot,
    extraTools: [
      createSettingsReadTool(deps.gate),
      createStackSettingsReadTool(deps.gate),
      createInferenceCapabilitiesReadTool(deps.gate),
      createModelProfilesReadTool(deps.gate),
      createInferenceRoutesReadTool(deps.inference),
      createFileRootsReadTool(deps.files),
      createToolLimitPrepareTool({ gate: deps.gate, kinds: () => kinds }),
      createConnectorPinPrepareTool(deps.gate),
      createInferenceRoutePrepareTool(deps.inference),
      createFileRootPrepareTool(deps.files),
    ],
    config: signedToolConfig(deps.gate),
    posture: deps.posture,
    audit: gateToolAudit(deps.gate),
  })
  for (const tool of toolkit.registry.tools) kinds.set(tool.name, tool.kind)
  return toolkit
}
