import {
  PROTOCOL_VERSION,
  type JsonRpcResponse,
  type McpCallResult,
  type McpToolDescriptor,
} from "./server"

// A minimal MCP client for the Ask loop (#1163): it speaks to a server through one function, so
// the in-process server and a test double look the same. It reads every reply field by field.

export type McpTransport = (
  message: unknown
) => Promise<JsonRpcResponse | undefined>

export class McpError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = "McpError"
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function parseDescriptor(value: unknown): McpToolDescriptor {
  if (
    !isRecord(value) ||
    typeof value.name !== "string" ||
    typeof value.description !== "string" ||
    !isRecord(value.inputSchema)
  )
    throw new McpError(-32603, "the server sent a malformed tool")
  return {
    name: value.name,
    description: value.description,
    inputSchema: value.inputSchema,
  }
}

function parseCallResult(value: unknown): McpCallResult {
  if (!isRecord(value) || !Array.isArray(value.content))
    throw new McpError(-32603, "the server sent a malformed tool result")
  const content: McpCallResult["content"] = []
  for (const part of value.content) {
    if (
      !isRecord(part) ||
      part.type !== "text" ||
      typeof part.text !== "string"
    )
      throw new McpError(-32603, "the server sent a malformed tool result")
    content.push({ type: "text", text: part.text })
  }
  return {
    content,
    ...(isRecord(value.structuredContent)
      ? { structuredContent: value.structuredContent }
      : {}),
    ...(value.isError === true ? { isError: true } : {}),
  }
}

export interface McpClient {
  initialize: () => Promise<void>
  listTools: () => Promise<McpToolDescriptor[]>
  callTool: (name: string, args: unknown) => Promise<McpCallResult>
}

export function createMcpClient(transport: McpTransport): McpClient {
  let next = 1
  const request = async (
    method: string,
    params?: unknown
  ): Promise<unknown> => {
    const id = next++
    const reply = await transport({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    })
    if (reply === undefined) throw new McpError(-32603, "no reply")
    if ("error" in reply)
      throw new McpError(reply.error.code, reply.error.message)
    if (reply.id !== id)
      throw new McpError(-32603, "reply is for another request")
    return reply.result
  }

  return {
    initialize: async () => {
      const result = await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "eido-ask", version: "1" },
      })
      if (!isRecord(result) || result.protocolVersion !== PROTOCOL_VERSION)
        throw new McpError(-32603, "the server speaks another protocol version")
      await transport({ jsonrpc: "2.0", method: "notifications/initialized" })
    },
    listTools: async () => {
      const result = await request("tools/list")
      if (!isRecord(result) || !Array.isArray(result.tools))
        throw new McpError(-32603, "the server sent a malformed tool list")
      return result.tools.map(parseDescriptor)
    },
    callTool: async (name, args) =>
      parseCallResult(await request("tools/call", { name, arguments: args })),
  }
}
