import { randomUUID } from "node:crypto"
import { isSettingsProposalRoute } from "@eido/schemas"
import { UNKNOWN_TOOL, type ToolAuditSink, type ToolOutcome } from "./audit"
import { isOffered, type TurnPosture } from "./posture"
import { effectiveConfig } from "./registry"
import type {
  Registry,
  ToolConfigTable,
  ToolDefinition,
  ToolResult,
} from "./registry"
import type { ToolStatus } from "./tools-tool"

// An MCP server for the settings toolkit (#1163): the JSON-RPC 2.0 subset a tool-using client needs
// (initialize, ping, tools/list, tools/call). It is a plain function from a message to a reply, so
// it runs in-process and over any transport. It never changes state: a tool that writes returns a
// proposal, and the owner approves it through the existing ceremony.

export const PROTOCOL_VERSION = "2025-06-18"

export type JsonRpcId = string | number

export interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcNotification {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown }
  | {
      jsonrpc: "2.0"
      id: JsonRpcId | null
      error: { code: number; message: string }
    }

export const INVALID_REQUEST = -32600
export const METHOD_NOT_FOUND = -32601
export const INVALID_PARAMS = -32602

export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpCallResult {
  content: { type: "text"; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export interface McpServerDeps {
  registry: Registry
  /**
   * The owner's current limits, read once per message. A tool missing from the table has its
   * shipped default. When it throws or rejects, every tool but the reads is off for that message.
   */
  config: () => ToolConfigTable | Promise<ToolConfigTable>
  /** The turn's injection posture, read on every call. */
  posture: () => TurnPosture
  audit: ToolAuditSink
  newRequestId?: () => string
}

export interface McpServer {
  handle: (message: unknown) => Promise<JsonRpcResponse | undefined>
  /** Every tool with its limits and whether this turn offers it. */
  status: () => Promise<ToolStatus[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function failure(
  id: JsonRpcId | null,
  code: number,
  message: string
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } }
}

function success(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

function describe(tool: ToolDefinition): McpToolDescriptor {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }
}

function toCallResult(result: ToolResult): McpCallResult {
  if (result.type === "proposal")
    return {
      content: [{ type: "text", text: result.summary }],
      structuredContent: { proposal: result.proposal },
    }
  return {
    content: [{ type: "text", text: result.text }],
    ...(result.data === undefined ? {} : { structuredContent: result.data }),
  }
}

function errorResult(text: string): McpCallResult {
  return { content: [{ type: "text", text }], isError: true }
}

export function createMcpServer(deps: McpServerDeps): McpServer {
  const newRequestId = deps.newRequestId ?? randomUUID

  // The limits for one message. An unreadable table (the gate is down, or its stored limits do not
  // verify) fails closed: reads keep their defaults, every other tool is off.
  const loadConfig = async (): Promise<ToolConfigTable> => {
    try {
      return await deps.config()
    } catch {
      return Object.fromEntries(
        deps.registry.tools
          .filter((tool) => tool.kind !== "read")
          .map((tool) => [tool.name, { enabled: false, approval: "signed" }])
      )
    }
  }

  const status = async (): Promise<ToolStatus[]> => {
    const table = await loadConfig()
    const posture = deps.posture()
    return deps.registry.tools.map((tool) => {
      const config = effectiveConfig(tool, table)
      return {
        name: tool.name,
        kind: tool.kind,
        enabled: config.enabled,
        approval: config.approval,
        offered: isOffered(tool, config, posture),
      }
    })
  }

  const offeredTools = (table: ToolConfigTable): ToolDefinition[] => {
    const posture = deps.posture()
    return deps.registry.tools.filter((tool) =>
      isOffered(tool, effectiveConfig(tool, table), posture)
    )
  }

  // The audit row is written before the reply leaves. If the sink fails the call fails closed:
  // the model gets no result, so nothing happens that the log does not show.
  const record = async (
    tool: string,
    outcome: ToolOutcome,
    requestId: string
  ): Promise<boolean> => {
    try {
      await deps.audit({ tool, outcome, requestId })
      return true
    } catch {
      return false
    }
  }

  const call = async (
    id: JsonRpcId,
    params: unknown
  ): Promise<JsonRpcResponse> => {
    const requestId = newRequestId()
    if (!isRecord(params) || typeof params.name !== "string") {
      await record(UNKNOWN_TOOL, "invalid", requestId)
      return failure(id, INVALID_PARAMS, "tools/call needs a tool name")
    }
    const tool = deps.registry.get(params.name)
    if (tool === undefined) {
      await record(UNKNOWN_TOOL, "invalid", requestId)
      return failure(id, INVALID_PARAMS, "unknown tool")
    }
    const table = await loadConfig()
    if (!offeredTools(table).some((offered) => offered.name === tool.name)) {
      await record(tool.name, "refused", requestId)
      return failure(id, INVALID_PARAMS, "tool is not available")
    }
    const parsed = tool.parse(params.arguments ?? {})
    if (!parsed.ok) {
      if (!(await record(tool.name, "invalid", requestId)))
        return failure(id, INVALID_REQUEST, "audit failed")
      return success(id, errorResult(`invalid arguments: ${parsed.reason}`))
    }
    let result: ToolResult
    try {
      result = await tool.run(parsed.value)
    } catch {
      if (!(await record(tool.name, "error", requestId)))
        return failure(id, INVALID_REQUEST, "audit failed")
      return success(id, errorResult("the tool failed"))
    }
    // Whatever a tool proposes, the owner is never sent to sign who gets what, a passkey or a stop.
    const route =
      result.type === "proposal" ? result.proposal.ceremony?.route : undefined
    if (route !== undefined && !isSettingsProposalRoute(route)) {
      await record(tool.name, "refused", requestId)
      return failure(id, INVALID_PARAMS, "that change is never offered")
    }
    const outcome = result.type === "proposal" ? "proposed" : "ok"
    if (!(await record(tool.name, outcome, requestId)))
      return failure(id, INVALID_REQUEST, "audit failed")
    return success(id, toCallResult(result))
  }

  const handle = async (
    message: unknown
  ): Promise<JsonRpcResponse | undefined> => {
    if (
      !isRecord(message) ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string"
    )
      return failure(null, INVALID_REQUEST, "not a JSON-RPC 2.0 message")
    const id = message.id
    // A message without an id is a notification: it gets no reply.
    if (id === undefined) return undefined
    if (typeof id !== "string" && typeof id !== "number")
      return failure(null, INVALID_REQUEST, "id must be a string or a number")
    switch (message.method) {
      case "initialize":
        return success(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "eido-settings", version: "1" },
        })
      case "ping":
        return success(id, {})
      case "tools/list":
        return success(id, {
          tools: offeredTools(await loadConfig()).map(describe),
        })
      case "tools/call":
        return call(id, message.params)
      default:
        return failure(id, METHOD_NOT_FOUND, "method not found")
    }
  }

  return { handle, status }
}
