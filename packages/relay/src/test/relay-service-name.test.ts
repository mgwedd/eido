import { describe, it } from "vitest"
import assert from "node:assert/strict"

import { renderConsentPage } from "../relay/consent.js"
import { parseConsentPurpose, parseServiceName } from "../relay/config.js"
import { AGENT_OFFLINE, AGENT_TIMEOUT, AgentHub } from "../relay/hub.js"

// A second relay on the same Mac (for another app) runs this same code. Its
// consent page and errors must name that app, so a grant for one is never
// mistaken for a grant for the other.

const view = {
  pendingId: "p",
  clientName: "Claude",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
}

describe("relay service name", () => {
  it("names a plain MCP server by default", () => {
    const html = renderConsentPage(view)
    assert.match(html, /<title>Allow access to MCP server<\/title>/)
    assert.match(html, /<h1>Allow access to MCP server\?<\/h1>/)
    assert.match(html, /wants to use the tools it offers through this relay\./)
    assert.equal(parseServiceName(undefined), "MCP server")
    assert.equal(parseConsentPurpose(" "), "use the tools it offers")
  })

  it("names the configured service and purpose instead", () => {
    const html = renderConsentPage({
      ...view,
      serviceName: parseServiceName("eido"),
      purpose: parseConsentPurpose(
        "read eido's status and propose actions you approve on your phone"
      ),
    })
    assert.match(html, /<title>Allow access to eido<\/title>/)
    assert.match(html, /<h1>Allow access to eido\?<\/h1>/)
    assert.match(
      html,
      /wants to read eido&#39;s status and propose actions you approve on your phone through this relay\./
    )
    assert.doesNotMatch(html, /Things/)
  })

  it("refuses markup, control characters and overlong values", () => {
    assert.throws(
      () => parseServiceName("<script>"),
      /MCP_RELAY_SERVICE_NAME may use/
    )
    assert.throws(
      () => parseServiceName("a\u0000b"),
      /MCP_RELAY_SERVICE_NAME may use/
    )
    assert.throws(() => parseServiceName("x".repeat(41)), /at most 40/)
    assert.throws(
      () => parseConsentPurpose("see https://evil.example"),
      /MCP_RELAY_CONSENT_PURPOSE may use/
    )
    assert.throws(() => parseConsentPurpose("y".repeat(121)), /at most 120/)
  })

  it("names the service in the hub's errors", async () => {
    const offline = new AgentHub({
      requestTimeoutMs: 50,
      serviceName: "eido",
      now: () => 0,
    })
    const reply = await offline.forward({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })
    assert.deepEqual(reply, {
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: AGENT_OFFLINE,
        message:
          "eido is not connected: it has not connected since the relay started 0 seconds ago. Nothing was done. " +
          "It may still be starting, so try again in a minute. If it stays away, check that the eido agent is running on the Mac.",
      },
    })

    const silent = new AgentHub({ requestTimeoutMs: 20, serviceName: "eido" })
    void silent.poll(1000)
    const late = await silent.forward({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })
    assert.deepEqual(late, {
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: AGENT_TIMEOUT,
        message:
          "eido host did not answer in time; the action may still have happened. Check before retrying.",
      },
    })
    silent.close()
  })
})
