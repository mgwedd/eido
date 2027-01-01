// Deliberately breaks gate-has-no-relay-server-libs: the gate imports the MCP SDK.
// CI asserts that dependency-cruiser fails on this file.
import { McpError } from "@modelcontextprotocol/sdk/types.js"

export const used = McpError
