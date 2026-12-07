import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { GET } from "@/app/dev/diagnostics/route"
import {
  resetWebSessionPublicKey,
  setWebSessionPublicKey,
} from "@/lib/auth/web-session"
import { isOwnerRequest } from "@/lib/dev-panel/owner"

const sdk = vi.hoisted(() => ({
  session: null as null | { user: Record<string, unknown> },
}))

vi.mock("@/lib/auth0", () => ({
  isAuth0Enabled: () => Boolean(process.env["AUTH0_DOMAIN"]),
  auth0: { getSession: () => Promise.resolve(sdk.session) },
}))

const ORIGIN = "http://localhost:3000"
const request = (cookie?: string) =>
  new NextRequest(new URL("/dev/diagnostics", ORIGIN), {
    headers: cookie ? { cookie: `eido_web_session=${cookie}` } : undefined,
  })

function mint(privateKey: KeyObject, exp: number): string {
  const enc = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url")
  const head = `${enc({ alg: "EdDSA", typ: "JWT" })}.${enc({
    sub: "owner_passkey_1",
    role: "owner",
    iat: exp - 3600,
    exp,
  })}`
  const sig = sign(null, Buffer.from(head, "utf8"), privateKey).toString(
    "base64url"
  )
  return `${head}.${sig}`
}

let privateKey: KeyObject
let dir: string
const exp = () => Math.floor(Date.now() / 1000) + 3600

beforeEach(async () => {
  const pair = generateKeyPairSync("ed25519")
  privateKey = pair.privateKey
  const x = pair.publicKey.export({ format: "jwk" }).x
  if (x === undefined) throw new Error("ed25519 jwk without x")
  setWebSessionPublicKey(x)
  dir = await mkdtemp(join(tmpdir(), "dev-panel-route-"))
  vi.stubEnv("NODE_ENV", "development")
  vi.stubEnv("EIDO_DEV_PANEL", "1")
  vi.stubEnv("AUTH0_DOMAIN", "")
  vi.stubEnv("EIDO_STACK_DIR", dir)
  vi.stubEnv("EIDO_STACK_LOG_DIR", join(dir, "logs"))
  vi.stubEnv("EIDO_GATE_PHONE_PORT", "1")
  vi.stubEnv("EIDO_CORE_PORT", "1")
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new TypeError("fetch failed")))
  )
})

afterEach(async () => {
  resetWebSessionPublicKey()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  sdk.session = null
  await rm(dir, { recursive: true, force: true })
})

describe("GET /dev/diagnostics", () => {
  it("answers the owner with redacted logs, setting names and no secret", async () => {
    vi.stubEnv("EIDO_OWNER_EMAIL", "owner-secret@example.test")
    await mkdir(join(dir, "gate"), { recursive: true })
    await writeFile(
      join(dir, "gate", "gate.log"),
      `${JSON.stringify({
        at: "2026-12-01T10:00:00.000Z",
        event: "egress.refused",
        reason: "connector_unknown",
        path: "/oauth/callback?code=4/0AbCdEfGhIjKlMnOpQrStUv&state=St4teSecretValue",
        token: "ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxxxxx",
        // Assembled at run time so the repo secret scan does not read the literal as a JWT.
        cookie: `eido_web_session=${["eyJhbGciOiJFZERTQSJ9", "eyJzdWIiOiJvd25lciJ9", "c2lnbmF0dXJl"].join(".")}`,
      })}\n`
    )
    const response = await GET(request(mint(privateKey, exp())))
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const body = await response.text()
    expect(body).toContain('"reason":"connector_unknown"')
    expect(body).toContain("/oauth/callback")
    expect(body).toContain('"name":"EIDO_OWNER_EMAIL","set":true')
    for (const secret of [
      "owner-secret@example.test",
      "4/0AbCdEfGhIjKlMnOpQrStUv",
      "St4teSecretValue",
      "ya29",
      "eyJhbGci",
      "c2lnbmF0dXJl",
    ])
      expect(body).not.toContain(secret)
  })

  it("is 404 when the panel is not enabled", async () => {
    vi.stubEnv("EIDO_DEV_PANEL", "")
    const response = await GET(request(mint(privateKey, exp())))
    expect(response.status).toBe(404)
    expect(await response.text()).toBe("")
  })

  it("is 404 in a production build even with the flag set", async () => {
    vi.stubEnv("NODE_ENV", "production")
    expect((await GET(request(mint(privateKey, exp())))).status).toBe(404)
  })

  it("is 404 without a valid owner session", async () => {
    expect((await GET(request())).status).toBe(404)
    expect((await GET(request("not.a.token"))).status).toBe(404)
    expect((await GET(request(mint(privateKey, 1)))).status).toBe(404)
  })
})

describe("isOwnerRequest with Auth0", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH0_DOMAIN", "tenant.example.invalid")
    vi.stubEnv("EIDO_OWNER_EMAIL", "owner@example.test")
    vi.stubEnv("EIDO_ASSISTANT_EMAILS", "assistant@example.test")
  })

  it("accepts the owner and nobody else", async () => {
    expect(await isOwnerRequest(request())).toBe(false)
    sdk.session = {
      user: { email: "assistant@example.test", email_verified: true },
    }
    expect(await isOwnerRequest(request())).toBe(false)
    sdk.session = {
      user: { email: "owner@example.test", email_verified: true },
    }
    expect(await isOwnerRequest(request())).toBe(true)
  })

  it("refuses when the allow-list is misconfigured", async () => {
    vi.stubEnv("EIDO_OWNER_EMAIL", "")
    sdk.session = {
      user: { email: "owner@example.test", email_verified: true },
    }
    expect(await isOwnerRequest(request())).toBe(false)
  })
})
