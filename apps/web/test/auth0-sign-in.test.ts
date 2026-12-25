import { generateKeyPairSync, randomBytes } from "node:crypto"
import type { NextRequest, NextResponse } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { GatePrepareApproval } from "@eido/schemas"
import { expiredUnlockUrl } from "@/lib/auth/unlock"
import { prepareApproval } from "@/lib/approval/sign"

import { createFakeAuth0, type FakeAuth0 } from "./fixtures/fake-auth0"
import { createFakeBrowser } from "./fixtures/fake-browser"

// The real proxy and the real Auth0 SDK against a fake tenant (#1096, #370): no mock of
// `@/lib/auth0`, so the redirect to Universal Login, the callback, the session cookie and the
// logout are the SDK's own. Only the network is faked.

const APP = "https://eido.example.invalid"
const DOMAIN = "tenant.example.invalid"
const OWNER = "owner@example.com"
const ASSISTANT = "assistant@example.com"
const STRANGER = "stranger@example.com"

type Proxy = (request: NextRequest) => Promise<NextResponse>

let tenant: FakeAuth0
let proxy: Proxy

async function boot(options: { allowSignUp?: boolean } = {}): Promise<void> {
  const clientId = "client-" + randomBytes(4).toString("hex")
  const clientSecret = randomBytes(24).toString("hex")
  tenant = createFakeAuth0({
    domain: DOMAIN,
    clientId,
    clientSecret,
    appOrigins: [APP],
    people: [
      { email: OWNER, sub: "auth0|owner" },
      { email: ASSISTANT, sub: "auth0|assistant" },
    ],
    ...options,
  })
  vi.stubEnv("AUTH0_DOMAIN", DOMAIN)
  vi.stubEnv("AUTH0_CLIENT_ID", clientId)
  vi.stubEnv("AUTH0_CLIENT_SECRET", clientSecret)
  vi.stubEnv("AUTH0_SECRET", randomBytes(32).toString("hex"))
  vi.stubEnv("APP_BASE_URL", APP)
  vi.stubEnv("EIDO_OWNER_EMAIL", OWNER)
  vi.stubEnv("EIDO_ASSISTANT_EMAILS", ASSISTANT)
  vi.stubEnv(
    "EIDO_WEB_ROLE_PRIVATE_KEY",
    generateKeyPairSync("ed25519")
      .privateKey.export({ format: "der", type: "pkcs8" })
      .toString("base64")
  )
  vi.stubGlobal("fetch", tenant.fetch)
  vi.resetModules()
  proxy = (await import("@/proxy")).proxy
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_AUTH0_ENABLED", "true")
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/** The claims inside an `eido_core_role` assertion (the signature is core's to check). */
function coreRoleClaims(token: string): {
  sub: string
  role: string
  permissions: string[]
} {
  const payload = token.split(".")[0] ?? ""
  const claims: unknown = JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8")
  )
  if (typeof claims !== "object" || claims === null)
    throw new Error("the core role assertion is not a JSON object")
  const { sub, role, permissions } = claims as Record<string, unknown>
  if (
    typeof sub !== "string" ||
    typeof role !== "string" ||
    !Array.isArray(permissions)
  )
    throw new Error("the core role assertion lacks sub, role or permissions")
  return { sub, role, permissions: permissions.map(String) }
}

const newBrowser = () => createFakeBrowser({ appOrigin: APP, tenant, proxy })

describe("sign-in with the owner", () => {
  it("sends a signed-out request to Universal Login, with the page to come back to", async () => {
    await boot()
    const browser = newBrowser()

    const nav = await browser.navigate("/queue?tab=all")

    expect(nav.hops.map((hop) => hop.path)).toEqual([
      "/queue?tab=all",
      "/auth/login?returnTo=%2Fqueue%3Ftab%3Dall",
    ])
    expect(nav.login).not.toBeNull()
    expect(browser.cookie("__session")).toBeUndefined()
  }, 30_000)

  it("lands on the page that was asked for, with the owner's session and core role", async () => {
    await boot()
    const browser = newBrowser()

    const nav = await browser.signIn(OWNER, "/queue?tab=all")

    expect(nav.last).toEqual({ kind: "next" })
    expect(nav.hops.at(-1)?.path).toBe("/queue?tab=all")
    expect(browser.cookie("__session")).toBeDefined()
    const assertion = browser.cookie("eido_core_role") ?? ""
    expect(coreRoleClaims(assertion)).toMatchObject({
      sub: "auth0|owner",
      role: "owner",
    })
    expect(tenant.tokenCalls()).toBe(1)
  }, 30_000)

  it("keeps the owner signed in on later pages without asking the tenant again", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(OWNER, "/")
    const callsBefore = tenant.calls.length

    const settings = await browser.navigate("/settings")
    const connectors = await browser.navigate("/connectors")

    expect(settings.last).toEqual({ kind: "next" })
    expect(connectors.last).toEqual({ kind: "next" })
    expect(tenant.calls.length).toBe(callsBefore)
  }, 30_000)
})

describe("the assistant", () => {
  it("signs in, then gets the 403 page everywhere the access map does not list", async () => {
    await boot()
    const browser = newBrowser()

    const first = await browser.signIn(ASSISTANT, "/queue")
    expect(first.last).toEqual({ kind: "rewrite", to: "/forbidden" })
    expect(browser.cookie("__session")).toBeDefined()

    for (const path of ["/", "/ask", "/settings", "/admin/status", "/unlock"]) {
      const page = await browser.navigate(path)
      expect(page.last, path).toEqual({ kind: "rewrite", to: "/forbidden" })
    }
    // The 403 page itself stays reachable so they can see why and sign out.
    expect((await browser.navigate("/forbidden")).last).toEqual({
      kind: "next",
    })
  }, 30_000)

  it("carries no core role while refused a page, so core's own check also refuses", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(ASSISTANT, "/queue")

    expect(browser.cookie("eido_core_role")).toBeUndefined()
  }, 30_000)
})

describe("a stranger", () => {
  it("gets no code and no session while sign-ups are off", async () => {
    await boot()
    const browser = newBrowser()
    const start = await browser.navigate("/queue")
    const tx = start.login?.tx ?? ""

    const result = tenant.submitEmail(tx, STRANGER)

    expect(result).toEqual({ kind: "signup_disabled" })
    expect(tenant.mailbox).toEqual([])
    expect(browser.cookie("__session")).toBeUndefined()
    expect((await browser.navigate("/queue")).login).not.toBeNull()
  }, 30_000)

  it("gets no session from a callback the tenant answers with access_denied", async () => {
    await boot()
    const browser = newBrowser()
    const start = await browser.navigate("/queue")
    const state = start.authorizeUrl?.searchParams.get("state") ?? ""
    expect(state).not.toBe("")

    const callback = await browser.request(
      `/auth/callback?error=access_denied&error_description=Signups%20are%20disabled&state=${encodeURIComponent(state)}`
    )

    expect(browser.cookie("__session")).toBeUndefined()
    expect(browser.cookie("eido_core_role")).toBeUndefined()
    expect(callback.outcome).toEqual({
      kind: "response",
      status: 500,
      body: "An error occurred during the authorization flow.",
    })
    expect((await browser.navigate("/queue")).login).not.toBeNull()
    expect(tenant.tokenCalls()).toBe(0)
  }, 30_000)

  it("is turned away by the allow-list even when the tenant lets them sign up", async () => {
    await boot({ allowSignUp: true })
    const browser = newBrowser()

    const nav = await browser.signIn(STRANGER, "/queue")

    expect(nav.last).toEqual({ kind: "rewrite", to: "/forbidden" })
    expect(browser.cookie("eido_core_role")).toBeUndefined()
  }, 30_000)
})

// The gate's answer to a prepare call with a live session. The hash is SHA-256 of the 7 bytes
// {"a":1}, worked out independently of the code under test (as in approval-sign.test.ts).
const PREPARED: GatePrepareApproval = {
  intentId: "intent-1",
  kind: "email.send",
  party: "eido",
  origin: "reactive",
  state: "pending",
  payload: '{"a":1}',
  payloadHash:
    "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862",
  nonce: "N".repeat(43),
  documentIds: [],
}

describe("Unlock after sign-in", () => {
  const GATE_SESSION_COOKIE = "eido_gate_session"

  /**
   * The gate as the browser meets it through /api/gate: a request carrying no gate session is
   * answered 401 `unauthenticated`. The cookies come from the same jar as the Auth0 session, so
   * the test sees what a signed-in browser really sends. (The gate's own check is tested in
   * packages/gate; this is the web side: does sign-in alone get past it.)
   */
  function stubGate(browser: ReturnType<typeof newBrowser>): string[] {
    const asked: string[] = []
    vi.stubGlobal("fetch", (input: RequestInfo | URL): Promise<Response> => {
      const href =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      const url = new URL(href, APP)
      asked.push(url.pathname)
      const cookies = browser.cookieHeader(url.pathname)
      if (
        !cookies
          .split("; ")
          .some((c) => c.startsWith(`${GATE_SESSION_COOKIE}=`))
      )
        return Promise.resolve(
          Response.json(
            { code: "unauthenticated", message: "Unlock first." },
            { status: 401 }
          )
        )
      return Promise.resolve(Response.json(PREPARED))
    })
    return asked
  }

  it("does not turn an Auth0 sign-in into a gate session", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(OWNER, "/queue")
    const asked = stubGate(browser)

    const prepared = await prepareApproval("intent-1")

    expect(asked).toEqual(["/api/gate/approvals/intent-1/nonce"])
    expect(prepared).toEqual({
      ok: false,
      error: { code: "unauthenticated", message: "Unlock first." },
    })
    expect(expiredUnlockUrl("/queue")).toBe("/unlock?next=%2Fqueue&expired=1")
    expect(browser.cookieNames()).not.toContain(GATE_SESSION_COOKIE)
    expect(browser.cookieNames()).not.toContain("eido_web_session")
  }, 30_000)

  it("lets the owner reach Unlock, and the gate session it starts is what opens approvals", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(OWNER, "/queue")
    const asked = stubGate(browser)

    expect((await browser.navigate("/unlock?next=%2Fqueue")).last).toEqual({
      kind: "next",
    })
    // The passkey login sets this cookie on the gate's own path, not the proxy.
    browser.setCookie(GATE_SESSION_COOKIE, "session", "/api/gate")
    const prepared = await prepareApproval("intent-1")

    expect(asked).toEqual(["/api/gate/approvals/intent-1/nonce"])
    expect(prepared).toEqual({ ok: true, value: PREPARED })
  }, 30_000)
})

describe("sign-out (#370)", () => {
  it("ends the session at the tenant too, and the next page asks for a fresh code", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(OWNER, "/queue")
    expect(tenant.hasSession(OWNER)).toBe(true)

    const out = await browser.navigate("/auth/logout")

    expect(out.hops.map((hop) => hop.path)).toEqual([
      "/auth/logout",
      "/",
      "/auth/login?returnTo=%2F",
    ])
    expect(out.login).not.toBeNull()
    // The logout response itself ends the core role assertion, not only the later page.
    expect(
      out.hops[0]?.setCookies.some((c) => c.startsWith("eido_core_role=;"))
    ).toBe(true)
    expect(tenant.hasSession(OWNER)).toBe(false)
    expect(browser.cookie("__session")).toBeUndefined()
    expect(browser.cookie("eido_core_role")).toBeUndefined()
    // A new sign-in needs a new code: nothing signs back in silently.
    const again = await browser.signIn(OWNER, "/queue")
    expect(again.last).toEqual({ kind: "next" })
    expect(tenant.mailbox).toHaveLength(2)
  }, 30_000)

  it("returns every later page to sign-in", async () => {
    await boot()
    const browser = newBrowser()
    await browser.signIn(OWNER, "/queue")
    await browser.navigate("/auth/logout")

    const page = await browser.navigate("/settings")

    expect(page.hops.map((hop) => hop.path)).toEqual([
      "/settings",
      "/auth/login?returnTo=%2Fsettings",
    ])
    expect(page.login).not.toBeNull()
  }, 30_000)
})
