import { generateKeyPairSync, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { WEB_SESSION_COOKIE } from "@eido/gate"
import { validateCoreApiError } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import {
  ROLE_COOKIE,
  createCallerRole,
  createRoleGuard,
  createWebSessionKey,
  permissionsFor,
  readCookie,
  verifyRoleAssertion,
} from "./caller-role"
import type { RoleAssertion } from "./caller-role"
import type { WebSessionKey } from "./caller-role"
import { listenCoreApi } from "./listen"
import type { CoreApi } from "./listen"

const web = generateKeyPairSync("ed25519")
const stranger = generateKeyPairSync("ed25519")
const NOW = new Date("2026-01-01T12:00:00Z")
const nowSeconds = NOW.getTime() / 1000

function token(
  claims: Partial<RoleAssertion> | Record<string, unknown>,
  privateKey: KeyObject = web.privateKey
): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: "auth0|assistant-1",
      role: "assistant",
      permissions: [],
      exp: nowSeconds + 600,
      ...claims,
    })
  ).toString("base64url")
  const signature = sign(null, Buffer.from(payload), privateKey)
  return `${payload}.${signature.toString("base64url")}`
}

// The gate's session: a JWT-shaped token over header.claims, Ed25519. Signed here by hand, from
// the format the gate documents, rather than with the gate's own signer.
const gateKeys = generateKeyPairSync("ed25519")
const gateKeyRaw = (() => {
  const jwk = gateKeys.publicKey.export({ format: "jwk" })
  if (typeof jwk.x !== "string") throw new Error("no public key")
  return jwk.x
})()

function sessionToken(
  claims: Record<string, unknown> = {},
  privateKey: KeyObject = gateKeys.privateKey
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: "JWT" })
  ).toString("base64url")
  const body = Buffer.from(
    JSON.stringify({
      sub: "owner",
      role: "owner",
      iat: nowSeconds - 60,
      exp: nowSeconds + 600,
      ...claims,
    })
  ).toString("base64url")
  const signature = sign(null, Buffer.from(`${header}.${body}`), privateKey)
  return `${header}.${body}.${signature.toString("base64url")}`
}

const OWNER = token({
  sub: "auth0|owner",
  role: "owner",
  permissions: ["profile:update", "obligation:resolve", "ask:query"],
})
const ASSISTANT = token({})

describe("verifyRoleAssertion", () => {
  it("returns the claims of a token the web app signed", () => {
    expect(verifyRoleAssertion(OWNER, web.publicKey, nowSeconds)).toEqual({
      sub: "auth0|owner",
      role: "owner",
      permissions: ["profile:update", "obligation:resolve", "ask:query"],
      exp: nowSeconds + 600,
    })
  })

  it("rejects a token signed by another key", () => {
    const forged = token({ role: "owner" }, stranger.privateKey)
    expect(verifyRoleAssertion(forged, web.publicKey, nowSeconds)).toBeNull()
  })

  it("rejects a payload edited after signing", () => {
    const signature = ASSISTANT.split(".")[1]
    const edited = Buffer.from(
      JSON.stringify({
        sub: "x",
        role: "owner",
        permissions: ["profile:update"],
        exp: nowSeconds + 600,
      })
    ).toString("base64url")
    expect(
      verifyRoleAssertion(`${edited}.${signature}`, web.publicKey, nowSeconds)
    ).toBeNull()
  })

  it("rejects a lapsed token, including at the second it lapses", () => {
    const lapsed = token({ exp: nowSeconds })
    expect(verifyRoleAssertion(lapsed, web.publicKey, nowSeconds)).toBeNull()
    expect(
      verifyRoleAssertion(lapsed, web.publicKey, nowSeconds - 1)
    ).not.toBeNull()
  })

  it.each([
    ["no dot", "abc"],
    ["three parts", "a.b.c"],
    ["empty", ""],
    ["bad signature bytes", "e30.!!"],
  ])("rejects a malformed token: %s", (_name, bad) => {
    expect(verifyRoleAssertion(bad, web.publicKey, nowSeconds)).toBeNull()
  })

  it.each([
    ["a role outside owner and assistant", { role: "admin" }],
    ["permissions that are not strings", { permissions: [1] }],
    ["an expiry that is not a number", { exp: "soon" }],
    ["a subject that is not a string", { sub: 7 }],
  ])("rejects signed claims with %s", (_name, claims) => {
    expect(
      verifyRoleAssertion(token(claims), web.publicKey, nowSeconds)
    ).toBeNull()
  })

  it("rejects a signed payload that is not JSON", () => {
    const payload = Buffer.from("not json").toString("base64url")
    const signature = sign(null, Buffer.from(payload), web.privateKey)
    expect(
      verifyRoleAssertion(
        `${payload}.${signature.toString("base64url")}`,
        web.publicKey,
        nowSeconds
      )
    ).toBeNull()
  })
})

describe("readCookie", () => {
  it("finds the named cookie among others", () => {
    expect(readCookie(`a=1; ${ROLE_COOKIE}=tok.sig; b=2`, ROLE_COOKIE)).toBe(
      "tok.sig"
    )
  })
  it("does not match a cookie whose name only ends the same way", () => {
    expect(readCookie(`x${ROLE_COOKIE}=nope`, ROLE_COOKIE)).toBeNull()
  })
  it("returns null without a header", () => {
    expect(readCookie(null, ROLE_COOKIE)).toBeNull()
  })
})

describe("permissionsFor", () => {
  it.each(["GET", "HEAD", "OPTIONS", "get"])("%s changes nothing", (m) => {
    expect(permissionsFor(m, "/profile")).toBeNull()
  })

  it.each([
    ["PATCH", "/profile", ["profile:update"]],
    ["PUT", "/default-entity", ["profile:update"]],
    ["POST", "/entities", ["profile:update"]],
    ["DELETE", "/entities/e1", ["profile:update"]],
    ["PUT", "/entity-assignments", ["profile:update"]],
    ["POST", "/connectors/simplefin/sync", ["connector:update"]],
    ["PUT", "/connectors/simplefin/assignments", ["connector:update"]],
    ["POST", "/ask", ["ask:query"]],
    ["POST", "/ask/stop", ["ask:query"]],
    ["POST", "/ask/leanings/reset", ["ask:query"]],
    ["POST", "/voice/turn", ["ask:query"]],
    ["POST", "/replies/draft", ["draft:create"]],
    ["POST", "/mail/archive", ["draft:create"]],
    ["PUT", "/mail/senders", ["obligation:resolve"]],
    ["POST", "/proposals", ["ask:query"]],
    ["POST", "/intents", ["document:update", "ask:query"]],
    ["POST", "/obligations/o1/resolve", ["obligation:resolve"]],
    ["PUT", `/documents/${"a".repeat(64)}/type`, ["document:update"]],
    ["POST", "/extractions/12/confirm", ["document:update"]],
    ["POST", "/extractions/confirm-card", ["document:update"]],
    ["POST", "/uploads", ["document:upload"]],
    ["POST", `/uploads/${"b".repeat(64)}/remove`, ["document:upload"]],
    ["POST", "/uploads/not-a-hash/remove", []],
    ["POST", "/collections", ["document:update", "ask:query"]],
    ["PATCH", "/collections/c1", ["document:update", "ask:query"]],
    ["PUT", "/collections/c1/members", ["document:update", "ask:query"]],
    ["DELETE", "/collections/c1/members", ["document:update", "ask:query"]],
    ["DELETE", "/collections/c1", []],
    ["POST", "/collections/c1/members", []],
    ["PATCH", "/collections/c1/members", []],
    ["POST", "/conversations", ["ask:query"]],
    ["PATCH", "/conversations", []],
    ["GET", "/conversations", ["approval:decide"]],
    ["GET", "/conversations/", ["approval:decide"]],
    ["GET", "/conversations/ask", ["approval:decide"]],
    ["GET", "/conversations/search", ["approval:decide"]],
    ["GET", "/things/todos", ["approval:decide"]],
    ["GET", "/memories", ["approval:decide"]],
    ["POST", "/memories", ["approval:decide"]],
    ["PATCH", "/memories/m1", ["approval:decide"]],
    ["DELETE", "/memories/m1", ["approval:decide"]],
    ["POST", "/memories/m1/undo", ["approval:decide"]],
    ["POST", "/memories/m1/more", []],
    ["POST", "/access/try", ["approval:decide"]],
    ["GET", "/password-notice", ["approval:decide"]],
    ["POST", "/password-notice", ["approval:decide"]],
  ])("%s %s needs %j", (method, path, needed) => {
    expect(permissionsFor(method, path)).toEqual(needed)
  })

  it("gives a state-changing request no row names an empty list, so nobody holds it", () => {
    expect(permissionsFor("POST", "/brand-new-route")).toEqual([])
    expect(permissionsFor("DELETE", "/profile")).toEqual([])
  })
})

describe("createRoleGuard", () => {
  const guard = createRoleGuard(web.publicKey, () => NOW)
  const call = async (method: string, path: string, jwt?: string) =>
    guard(
      new Request(`http://127.0.0.1:8789${path}`, {
        method,
        headers: jwt === undefined ? {} : { cookie: `${ROLE_COOKIE}=${jwt}` },
      }),
      path
    )

  it("lets a read through with no assertion", async () => {
    expect(await call("GET", "/profile")).toBeNull()
  })

  it("keeps the to-do names behind waiting approvals to the owner", async () => {
    const decider = token({ role: "owner", permissions: ["approval:decide"] })
    expect(await call("GET", "/things/todos", decider)).toBeNull()
    expect((await call("GET", "/things/todos", ASSISTANT))?.status).toBe(403)
    expect((await call("GET", "/things/todos"))?.status).toBe(401)
  })

  it("keeps the owner's memories to the owner, reading them included", async () => {
    const decider = token({ role: "owner", permissions: ["approval:decide"] })
    for (const [method, path] of [
      ["GET", "/memories"],
      ["POST", "/memories"],
      ["PATCH", "/memories/m1"],
      ["DELETE", "/memories/m1"],
      ["POST", "/memories/m1/undo"],
    ] as const) {
      expect(await call(method, path, decider)).toBeNull()
      expect((await call(method, path, ASSISTANT))?.status).toBe(403)
      expect((await call(method, path))?.status).toBe(401)
    }
  })

  it("answers 401 to a change with no cookie", async () => {
    const response = await call("PATCH", "/profile")
    expect(response?.status).toBe(401)
    expect(await response?.json()).toEqual({
      error: { code: "unauthenticated", message: "sign in again" },
    })
  })

  it("builds both refusals as valid CoreApiError bodies", async () => {
    const unauthenticated: unknown = await (
      await call("PATCH", "/profile")
    )?.json()
    expect(validateCoreApiError(unauthenticated).ok).toBe(true)
    const forbidden: unknown = await (
      await call("PATCH", "/profile", token({}))
    )?.json()
    expect(validateCoreApiError(forbidden).ok).toBe(true)
  })

  it("answers 401 to a change whose assertion has lapsed", async () => {
    const lapsed = token({
      exp: nowSeconds - 1,
      permissions: ["profile:update"],
    })
    expect((await call("PATCH", "/profile", lapsed))?.status).toBe(401)
  })

  it("answers 403 to an assistant for every change it holds no permission for", async () => {
    expect((await call("PATCH", "/profile", ASSISTANT))?.status).toBe(403)
    expect(
      (await call("POST", "/obligations/o1/done", ASSISTANT))?.status
    ).toBe(403)
  })

  it("lets a role through the route its permission names, and no other", async () => {
    expect(await call("PATCH", "/profile", OWNER)).toBeNull()
    expect((await call("POST", "/replies/draft", OWNER))?.status).toBe(403)
  })

  it("lets either collection permission through every collection change, and an assistant none", async () => {
    const filer = token({ role: "owner", permissions: ["document:update"] })
    const asker = token({ role: "owner", permissions: ["ask:query"] })
    for (const [method, path] of [
      ["POST", "/collections"],
      ["PATCH", "/collections/c1"],
      ["PUT", "/collections/c1/members"],
      ["DELETE", "/collections/c1/members"],
    ] as const) {
      expect(await call(method, path, filer)).toBeNull()
      expect(await call(method, path, asker)).toBeNull()
      expect((await call(method, path, ASSISTANT))?.status).toBe(403)
    }
  })

  it("refuses an unlisted state-changing route even for a role with every listed permission", async () => {
    expect((await call("POST", "/brand-new-route", OWNER))?.status).toBe(403)
  })
})

describe("createRoleGuard with the gate's web session", () => {
  const key: WebSessionKey = () => Promise.resolve(gateKeyRaw)
  const guard = createRoleGuard(web.publicKey, () => NOW, key)
  const call = async (
    method: string,
    path: string,
    cookies: Record<string, string>
  ) =>
    guard(
      new Request(`http://127.0.0.1:8789${path}`, {
        method,
        headers: {
          cookie: Object.entries(cookies)
            .map(([name, value]) => `${name}=${value}`)
            .join("; "),
        },
      }),
      path
    )

  it("lets the owner's session through every route a permission names", async () => {
    const cookies = { [WEB_SESSION_COOKIE]: sessionToken() }
    expect(await call("POST", "/ask", cookies)).toBeNull()
    expect(await call("POST", "/voice/turn", cookies)).toBeNull()
    expect(await call("POST", "/replies/draft", cookies)).toBeNull()
    expect(await call("PUT", "/collections/c1/members", cookies)).toBeNull()
    expect(await call("GET", "/things/todos", cookies)).toBeNull()
  })

  it("still refuses an unlisted state-changing route to the owner's session", async () => {
    const cookies = { [WEB_SESSION_COOKIE]: sessionToken() }
    expect((await call("POST", "/brand-new-route", cookies))?.status).toBe(403)
  })

  it("answers 401 to a session signed by another key", async () => {
    const forged = sessionToken({}, stranger.privateKey)
    expect(
      (await call("POST", "/ask", { [WEB_SESSION_COOKIE]: forged }))?.status
    ).toBe(401)
  })

  it("answers 401 to a lapsed session", async () => {
    const lapsed = sessionToken({ exp: nowSeconds - 1 })
    expect(
      (await call("POST", "/ask", { [WEB_SESSION_COOKIE]: lapsed }))?.status
    ).toBe(401)
  })

  it("answers 401 to a session whose claims were edited after signing", async () => {
    const [header, , signature] = sessionToken().split(".")
    const edited = Buffer.from(
      JSON.stringify({
        sub: "someone-else",
        role: "owner",
        iat: nowSeconds - 60,
        exp: nowSeconds + 600,
      })
    ).toString("base64url")
    expect(
      (
        await call("POST", "/ask", {
          [WEB_SESSION_COOKIE]: `${header}.${edited}.${signature}`,
        })
      )?.status
    ).toBe(401)
  })

  it("answers 401 to a session whose role is not owner", async () => {
    const assistant = sessionToken({ role: "assistant" })
    expect(
      (await call("POST", "/ask", { [WEB_SESSION_COOKIE]: assistant }))?.status
    ).toBe(401)
  })

  it("answers 401 when the gate's key cannot be had, even for a genuine session", async () => {
    const unavailable = createRoleGuard(
      web.publicKey,
      () => NOW,
      () => Promise.resolve(null)
    )
    const response = await unavailable(
      new Request("http://127.0.0.1:8789/ask", {
        method: "POST",
        headers: { cookie: `${WEB_SESSION_COOKIE}=${sessionToken()}` },
      }),
      "/ask"
    )
    expect(response?.status).toBe(401)
  })

  it("lets a valid role cookie decide alone: an assistant is not upgraded by an owner session", async () => {
    const response = await call("PATCH", "/profile", {
      [ROLE_COOKIE]: ASSISTANT,
      [WEB_SESSION_COOKIE]: sessionToken(),
    })
    expect(response?.status).toBe(403)
  })

  it("falls back to the session when the role cookie is forged", async () => {
    const forged = token({ role: "assistant" }, stranger.privateKey)
    expect(
      await call("POST", "/ask", {
        [ROLE_COOKIE]: forged,
        [WEB_SESSION_COOKIE]: sessionToken(),
      })
    ).toBeNull()
  })

  it("never asks for the gate's key on a read or when a role cookie suffices", async () => {
    let asked = 0
    const counting = createRoleGuard(
      web.publicKey,
      () => NOW,
      () => {
        asked += 1
        return Promise.resolve(gateKeyRaw)
      }
    )
    await counting(new Request("http://127.0.0.1:8789/profile"), "/profile")
    await counting(
      new Request("http://127.0.0.1:8789/profile", {
        method: "PATCH",
        headers: { cookie: `${ROLE_COOKIE}=${OWNER}` },
      }),
      "/profile"
    )
    expect(asked).toBe(0)
  })
})

describe("createWebSessionKey", () => {
  it("fetches once and serves the key from memory afterwards", async () => {
    let fetched = 0
    const key = createWebSessionKey(() => {
      fetched += 1
      return Promise.resolve("k1")
    })
    expect(await key()).toBe("k1")
    expect(await key()).toBe("k1")
    expect(fetched).toBe(1)
  })

  it("shares one fetch between calls that arrive together", async () => {
    let fetched = 0
    const key = createWebSessionKey(async () => {
      fetched += 1
      await Promise.resolve()
      return "k1"
    })
    expect(await Promise.all([key(), key(), key()])).toEqual(["k1", "k1", "k1"])
    expect(fetched).toBe(1)
  })

  it("gives null on a failed fetch and asks again on the next call", async () => {
    let fetched = 0
    const key = createWebSessionKey(() => {
      fetched += 1
      return fetched === 1
        ? Promise.reject(new Error("gate down"))
        : Promise.resolve("k2")
    })
    expect(await key()).toBeNull()
    expect(await key()).toBe("k2")
    expect(fetched).toBe(2)
  })
})

describe("createCallerRole with the gate's web session", () => {
  const key: WebSessionKey = () => Promise.resolve(gateKeyRaw)
  const roleOf = createCallerRole(web.publicKey, () => NOW, key)
  const withCookie = (cookie: string) =>
    new Request("http://127.0.0.1:8789/ask", {
      method: "POST",
      headers: { cookie },
    })

  it("reads a valid session as the owner", async () => {
    expect(
      await roleOf(withCookie(`${WEB_SESSION_COOKIE}=${sessionToken()}`))
    ).toBe("owner")
  })

  it("reads a forged or lapsed session, or none, as the assistant", async () => {
    expect(
      await roleOf(
        withCookie(
          `${WEB_SESSION_COOKIE}=${sessionToken({}, stranger.privateKey)}`
        )
      )
    ).toBe("assistant")
    expect(
      await roleOf(
        withCookie(
          `${WEB_SESSION_COOKIE}=${sessionToken({ exp: nowSeconds - 1 })}`
        )
      )
    ).toBe("assistant")
    expect(await roleOf(withCookie(""))).toBe("assistant")
  })

  it("keeps a valid assistant role cookie as the assistant despite an owner session", async () => {
    expect(
      await roleOf(
        withCookie(
          `${ROLE_COOKIE}=${ASSISTANT}; ${WEB_SESSION_COOKIE}=${sessionToken()}`
        )
      )
    ).toBe("assistant")
  })
})

describe("createCallerRole", () => {
  const roleOf = createCallerRole(web.publicKey, () => NOW)
  const request = (jwt?: string) =>
    new Request("http://127.0.0.1:8789/ask", {
      method: "POST",
      headers: jwt === undefined ? {} : { cookie: `${ROLE_COOKIE}=${jwt}` },
    })

  it("reads the role from a valid assertion", () => {
    expect(roleOf(request(OWNER))).toBe("owner")
    expect(roleOf(request(ASSISTANT))).toBe("assistant")
  })

  it("reads a missing, forged or lapsed assertion as the assistant", () => {
    expect(roleOf(request())).toBe("assistant")
    expect(roleOf(request(token({ role: "owner" }, stranger.privateKey)))).toBe(
      "assistant"
    )
    expect(roleOf(request(token({ role: "owner", exp: nowSeconds - 1 })))).toBe(
      "assistant"
    )
  })
})

describe("core over HTTP with a role key", () => {
  const open: CoreApi[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map((api) => api.close()))
  })

  async function send(
    method: string,
    path: string,
    jwt?: string
  ): Promise<{ status: number; body: string }> {
    const api = await listenCoreApi({
      profile: createProfileStore(openIndex(":memory:"), {
        audit: () => Promise.resolve(),
      }),
      host: "127.0.0.1",
      port: 0,
      basePath: "/api/core",
      allowedHosts: [],
      rolePublicKey: web.publicKey,
    })
    open.push(api)
    const response = await fetch(`http://${api.host}:${api.port}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(jwt === undefined ? {} : { cookie: `${ROLE_COOKIE}=${jwt}` }),
      },
      body:
        method === "GET"
          ? undefined
          : JSON.stringify({
              displayName: "Test Owner",
              timezone: "Europe/Zurich",
              signature: "New",
            }),
    })
    return { status: response.status, body: await response.text() }
  }

  // The listener reads the real clock, so sign a fresh assertion.
  const live = (claims: Partial<RoleAssertion>) =>
    token({ exp: Date.now() / 1000 + 600, ...claims })

  it("refuses an assistant's direct PATCH /api/core/profile", async () => {
    const refused = await send("PATCH", "/api/core/profile", live({}))
    expect(refused.status).toBe(403)
    expect(JSON.parse(refused.body)).toEqual({
      error: {
        code: "forbidden",
        message: "you do not have access to this action",
      },
    })
  })

  it("serves the same PATCH to a role holding profile:update", async () => {
    const allowed = await send(
      "PATCH",
      "/api/core/profile",
      live({ role: "owner", permissions: ["profile:update"] })
    )
    expect(allowed.status).toBe(200)
  })

  it("still serves reads without an assertion", async () => {
    expect((await send("GET", "/api/core/profile")).status).toBe(200)
  })
})

describe("core over HTTP with the gate's web session", () => {
  const open: CoreApi[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map((api) => api.close()))
  })

  async function patchProfile(
    cookie: string,
    webSessionKey: WebSessionKey
  ): Promise<number> {
    const api = await listenCoreApi({
      profile: createProfileStore(openIndex(":memory:"), {
        audit: () => Promise.resolve(),
      }),
      host: "127.0.0.1",
      port: 0,
      basePath: "/api/core",
      allowedHosts: [],
      rolePublicKey: web.publicKey,
      webSessionKey,
    })
    open.push(api)
    const response = await fetch(
      `http://${api.host}:${api.port}/api/core/profile`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          displayName: "Test Owner",
          timezone: "Europe/Zurich",
          signature: "New",
        }),
      }
    )
    return response.status
  }

  // The listener reads the real clock, so the session is minted relative to it.
  const live = (claims: Record<string, unknown> = {}, key = gateKeys) => {
    const issued = Math.floor(Date.now() / 1000)
    return sessionToken(
      { iat: issued - 5, exp: issued + 600, ...claims },
      key.privateKey
    )
  }
  const gateKey: WebSessionKey = () => Promise.resolve(gateKeyRaw)

  it("serves an owner's change to the app that carries the gate's session", async () => {
    expect(await patchProfile(`${WEB_SESSION_COOKIE}=${live()}`, gateKey)).toBe(
      200
    )
  })

  it("refuses the same change when the session is forged", async () => {
    expect(
      await patchProfile(`${WEB_SESSION_COOKIE}=${live({}, stranger)}`, gateKey)
    ).toBe(401)
  })

  it("refuses the change when the gate's key is unavailable", async () => {
    expect(
      await patchProfile(`${WEB_SESSION_COOKIE}=${live()}`, () =>
        Promise.resolve(null)
      )
    ).toBe(401)
  })
})
