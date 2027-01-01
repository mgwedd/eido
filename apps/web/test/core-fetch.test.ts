import { describe, expect, it, vi } from "vitest"

import { TRACE_HEADER } from "@eido/schemas"

import { withCoreRoleRefresh, withCoreSignIn } from "@/lib/auth/core-fetch"

const unauthenticated = () =>
  Response.json(
    { error: { code: "unauthenticated", message: "sign in again" } },
    { status: 401 }
  )

function setup(responses: Response[]) {
  const base = vi.fn<typeof fetch>()
  for (const r of responses) base.mockResolvedValueOnce(r)
  const leave = vi.fn()
  return { base, leave, fetch: withCoreRoleRefresh(base, leave) }
}

describe("withCoreRoleRefresh", () => {
  it("refreshes the cookie and retries a core 401 once", async () => {
    const ok = Response.json({ ok: true })
    const { base, fetch } = setup([
      unauthenticated(),
      new Response(null, { status: 204 }),
      ok,
    ])
    const init = { method: "POST", body: "{}" }
    expect(await fetch("/api/core/ask", init)).toBe(ok)
    expect(base).toHaveBeenCalledTimes(3)
    expect(base.mock.calls[1]?.[0]).toBe("/auth/core-role")
    expect(base.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      cache: "no-store",
    })
    expect(base.mock.calls[2]).toEqual(["/api/core/ask", init])
  })

  it("does not retry twice", async () => {
    const { base, leave, fetch } = setup([
      unauthenticated(),
      new Response(null, { status: 204 }),
      unauthenticated(),
    ])
    expect((await fetch("/api/core/ask", { method: "POST" })).status).toBe(401)
    expect(base).toHaveBeenCalledTimes(3)
    expect(leave).not.toHaveBeenCalled()
  })

  it("returns the first 401 when the refresh is refused or fails, and leaves for a sign-in only when refused", async () => {
    const refused = setup([
      unauthenticated(),
      new Response(null, { status: 401 }),
    ])
    expect((await refused.fetch("/api/core/ask")).status).toBe(401)
    expect(refused.base).toHaveBeenCalledTimes(2)
    expect(refused.leave).toHaveBeenCalledOnce()

    const base = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(unauthenticated())
      .mockRejectedValueOnce(new TypeError("offline"))
    const leave = vi.fn()
    expect(
      (await withCoreRoleRefresh(base, leave)("/api/core/ask")).status
    ).toBe(401)
    expect(leave).not.toHaveBeenCalled()
  })

  it("leaves other responses and other paths alone", async () => {
    const forbidden = Response.json(
      { error: { code: "forbidden", message: "no" } },
      { status: 403 }
    )
    const a = setup([forbidden])
    expect(await a.fetch("/api/core/ask")).toBe(forbidden)
    expect(a.base).toHaveBeenCalledTimes(1)

    const gate = unauthenticated()
    const b = setup([gate])
    expect(await b.fetch("/api/gate/approvals")).toBe(gate)
    expect(b.base).toHaveBeenCalledTimes(1)

    const plain = new Response("nope", { status: 401 })
    const c = setup([plain])
    expect(await c.fetch(new URL("http://x.test/api/core/ask"))).toBe(plain)
    expect(c.base).toHaveBeenCalledTimes(1)
  })

  it("reads the path from a Request", async () => {
    const ok = Response.json({})
    const { base, fetch } = setup([
      unauthenticated(),
      new Response(null, { status: 204 }),
      ok,
    ])
    await fetch(
      new Request("http://x.test/api/core/intents", { method: "POST" })
    )
    expect(base).toHaveBeenCalledTimes(3)
  })

  it("sends the refresh under the trace id of the request it retries", async () => {
    const { base, fetch } = setup([
      unauthenticated(),
      new Response(null, { status: 204 }),
      Response.json({}),
    ])
    await fetch("/api/core/ask", { headers: { [TRACE_HEADER]: "trace-abc" } })
    const refreshInit = base.mock.calls[1]?.[1]
    expect(new Headers(refreshInit?.headers).get(TRACE_HEADER)).toBe(
      "trace-abc"
    )
  })

  it("gives the refresh a fresh trace id when the request had none", async () => {
    const { base, fetch } = setup([
      unauthenticated(),
      new Response(null, { status: 204 }),
      Response.json({}),
    ])
    await fetch("/api/core/ask")
    const sent = new Headers(base.mock.calls[1]?.[1]?.headers).get(TRACE_HEADER)
    expect(sent).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe("withCoreSignIn", () => {
  const signIn = (response: Response) => {
    const leave = vi.fn()
    const base = vi.fn<typeof fetch>().mockResolvedValue(response)
    return { leave, base, fetch: withCoreSignIn(base, leave) }
  }

  it("leaves for the unlock page when core says that the session has ended", async () => {
    const { leave, base, fetch } = signIn(unauthenticated())
    expect((await fetch("/api/core/profile")).status).toBe(401)
    expect(leave).toHaveBeenCalledOnce()
    expect(base).toHaveBeenCalledOnce()
  })

  it.each([
    ["an answer", "/api/core/profile", Response.json({})],
    [
      "a gate that does not answer",
      "/api/core/profile",
      Response.json(
        { error: { code: "gate_unavailable", message: "x" } },
        { status: 503 }
      ),
    ],
    ["another service's 401", "/api/gate/approvals", unauthenticated()],
  ])("stays for %s", async (_what, path, response) => {
    const { leave, fetch } = signIn(response)
    expect(await fetch(path)).toBe(response)
    expect(leave).not.toHaveBeenCalled()
  })
})
