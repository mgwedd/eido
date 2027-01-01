import { describe, it } from "vitest"
import assert from "node:assert/strict"

import { renderConsentPage, setConsentHeaders } from "../relay/consent.js"

describe("consent page referrer policy", () => {
  // `no-referrer` makes browsers send `Origin: null` on the same-origin form
  // POST, which the /consent origin check then refuses ("Cross-site request
  // refused"). same-origin keeps the real Origin and still sends no Referer
  // to other sites.
  it("is same-origin in the header and the meta tag", () => {
    const headers = new Map<string, string>()
    setConsentHeaders(
      { setHeader: (k: string, v: string) => headers.set(k, v) } as never,
      ["https://claude.ai/api/mcp/auth_callback"]
    )
    assert.equal(headers.get("Referrer-Policy"), "same-origin")
    const html = renderConsentPage({
      clientName: "Claude",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      pendingId: "p",
    })
    assert.match(html, /<meta name="referrer" content="same-origin">/)
  })
})
