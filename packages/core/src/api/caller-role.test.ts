import { generateKeyPairSync, sign } from "node:crypto"
import type { KeyObject } from "node:crypto"
import { GateRequestError, WEB_SESSION_COOKIE } from "@eido/gate"
import { validateCoreApiError } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openIndex } from "../index/schema"
import { createProfileStore } from "../profile/index"
import {
  GATE_WAIT_MS,
  HALF_UPDATED,
  ROLE_COOKIE,
  SESSION_CHECK_MS,
  createAdmission,
  createSessionCheck,
  createWebSessionKey,
  permissionsFor,
  readCookie,
  verifyRoleAssertion,
} from "./caller-role"
import type {
  Admission,
  Caller,
  GateSessions,
  RoleAssertion,
  SessionState,
} from "./caller-role"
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

/** The gate's sessions with its key, and one answer to whether a session still runs. */
const sessionsThat = (state: SessionState): GateSessions => ({
  key: () => Promise.resolve(gateKeyRaw),
  check: () => Promise.resolve(state),
})

/** The response that refuses a request, or null when it is let in. */
const refusalOf = async (
  admit: Admission,
  request: Request,
  path: string
): Promise<Response | null> => {
  const caller = await admit(request, path)
  return caller instanceof Response ? caller : null
}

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
    ["GET", "/catch-up", ["draft:create"]],
    ["GET", "/catch-up/groups/newsletters", ["draft:create"]],
    ["PUT", "/catch-up", ["draft:create"]],
    ["POST", "/catch-up/read", ["draft:create"]],
    ["POST", "/catch-up/clear", ["draft:create"]],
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
    ["GET", "/ask/readers", ["approval:decide"]],
    ["POST", "/access/try", ["approval:decide"]],
    ["GET", "/routines", ["approval:decide"]],
    ["POST", "/routines/try", ["approval:decide"]],
    ["POST", "/routines/draft", ["approval:decide"]],
    ["POST", "/routines", []],
    ["GET", "/password-notice", ["approval:decide"]],
    ["POST", "/password-notice", ["approval:decide"]],
    ["POST", "/password-notice/tidy", ["approval:decide"]],
  ])("%s %s needs %j", (method, path, needed) => {
    expect(permissionsFor(method, path)).toEqual(needed)
  })

  it("gives a state-changing request no row names an empty list, so nobody holds it", () => {
    expect(permissionsFor("POST", "/brand-new-route")).toEqual([])
    expect(permissionsFor("DELETE", "/profile")).toEqual([])
  })
})

describe("createAdmission with a role assertion", () => {
  const admit = createAdmission({
    rolePublicKey: web.publicKey,
    now: () => NOW,
  })
  const call = async (method: string, path: string, jwt?: string) =>
    refusalOf(
      admit,
      new Request(`http://127.0.0.1:8789${path}`, {
        method,
        headers: jwt === undefined ? {} : { cookie: `${ROLE_COOKIE}=${jwt}` },
      }),
      path
    )

  it("lets either role read, and nobody without a valid assertion", async () => {
    expect(await call("GET", "/profile", OWNER)).toBeNull()
    expect(await call("GET", "/profile", ASSISTANT)).toBeNull()
    const forged = token({ role: "owner" }, stranger.privateKey)
    expect((await call("GET", "/profile", forged))?.status).toBe(401)
    expect((await call("GET", "/profile"))?.status).toBe(401)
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

describe("createAdmission with the gate's session", () => {
  const admitting = (sessions: GateSessions) =>
    createAdmission({ rolePublicKey: web.publicKey, sessions, now: () => NOW })
  const admit = admitting(sessionsThat("runs"))
  const call = async (
    method: string,
    path: string,
    cookies: Record<string, string>,
    by: Admission = admit
  ) =>
    refusalOf(
      by,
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

  it("invariant: refuses every request of a session that has ended, reads included", async () => {
    const ended = admitting(sessionsThat("ended"))
    const cookies = { [WEB_SESSION_COOKIE]: sessionToken() }
    for (const [method, path] of [
      ["GET", "/profile"],
      ["GET", "/mail"],
      ["GET", "/no-such-route"],
      ["POST", "/ask"],
      ["POST", "/proposals"],
      ["POST", "/mail/archive"],
    ] as const) {
      const refused = await call(method, path, cookies, ended)
      expect([path, refused?.status]).toEqual([path, 401])
    }
  })

  it.each([
    ["its key", { ...sessionsThat("runs"), key: () => Promise.resolve(null) }],
    ["the session", sessionsThat("unknown")],
  ])(
    "invariant: lets nobody in on a session while the gate cannot be asked about %s",
    async (_what, sessions) => {
      const refused = await call(
        "GET",
        "/profile",
        { [WEB_SESSION_COOKIE]: sessionToken() },
        admitting(sessions)
      )
      expect(refused?.status).toBe(503)
      expect(await refused?.json()).toEqual({
        error: {
          code: "gate_unavailable",
          message:
            "the gate is not answering, so your sign-in cannot be checked; try again in a moment",
        },
      })
    }
  )

  it("says that eido is half updated when the gate is older than core, and lets nobody in", async () => {
    const refused = await call(
      "GET",
      "/profile",
      { [WEB_SESSION_COOKIE]: sessionToken() },
      admitting(sessionsThat("outdated"))
    )
    expect(refused?.status).toBe(503)
    expect(await refused?.json()).toEqual({
      error: { code: "gate_unavailable", message: HALF_UPDATED },
    })
    expect(HALF_UPDATED).toContain("pnpm stack:update")
  })

  describe("while the gate does not answer", () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    /** Each question takes its two seconds to fail for the first `seconds`, then the gate says `then`. */
    const heldUpFor = (seconds: number, then: SessionState): GateSessions => {
      const from = performance.now()
      return {
        ...sessionsThat(then),
        check: async () => {
          if (performance.now() - from >= seconds * 1000) return then
          await new Promise((resolve) => setTimeout(resolve, 2000))
          return "unknown"
        },
      }
    }
    /** What `work` comes to, and the whole seconds it took. */
    const timed = async <T>(work: Promise<T>) => {
      const from = performance.now()
      let end: { result: T; seconds: number } | undefined
      void work.then((result) => {
        const seconds = Math.floor((performance.now() - from) / 1000)
        end = { result, seconds }
      })
      while (end === undefined) await vi.advanceTimersByTimeAsync(50)
      return end
    }
    const request = (sessions: GateSessions) =>
      admitting(sessions)(
        new Request("http://127.0.0.1:8789/profile", {
          headers: { cookie: `${WEB_SESSION_COOKIE}=${sessionToken()}` },
        }),
        "/profile"
      )
    const statusOf = async (work: Promise<Caller | Response | null>) => {
      const { result, seconds } = await timed(work)
      return {
        status: result instanceof Response ? result.status : 200,
        seconds,
      }
    }

    it("lets a request in once a gate that was held up says that its session runs", async () => {
      const { status, seconds } = await statusOf(request(heldUpFor(10, "runs")))
      expect(status).toBe(200)
      expect(seconds).toBeLessThan(13)
    })

    it("invariant: lets nobody in before a yes, and refuses as soon as it hears a no", async () => {
      const { status, seconds } = await statusOf(request(heldUpFor(1, "ended")))
      expect([status, seconds]).toEqual([401, 2])
      expect((await statusOf(request(heldUpFor(60, "runs")))).status).toBe(503)
    })

    it("refuses within two seconds when the gate is not running", async () => {
      const { status, seconds } = await statusOf(
        request(sessionsThat("unknown"))
      )
      expect(status).toBe(503)
      expect(seconds).toBeLessThan(2)
    })

    it("waits for the gate's key as well", async () => {
      let asked = 0
      const key = () => Promise.resolve((asked += 1) < 5 ? null : gateKeyRaw)
      const sessions = { ...sessionsThat("runs"), key }
      expect((await statusOf(request(sessions))).status).toBe(200)
    })

    it("holds an answer that is made for fifteen seconds, and gives it up at once on a no", async () => {
      let state: SessionState = "runs"
      const { result: caller } = await timed(
        request({
          ...sessionsThat("runs"),
          check: () => Promise.resolve(state),
        })
      )
      if (caller instanceof Response) throw new Error("not let in")
      state = "unknown"
      const given = statusOf(caller.ended())
      expect(await given).toEqual({ status: 503, seconds: GATE_WAIT_MS / 1000 })
      const back = statusOf(caller.ended())
      setTimeout(() => (state = "runs"), 9_000)
      expect((await back).status).toBe(200)
      state = "ended"
      expect(await statusOf(caller.ended())).toEqual({
        status: 401,
        seconds: 0,
      })
    })
  })

  it("invariant: without a role key the gate's session is the only way in", async () => {
    const passkeyOnly = createAdmission({
      sessions: sessionsThat("runs"),
      now: () => NOW,
    })
    expect(
      await call(
        "POST",
        "/ask",
        { [WEB_SESSION_COOKIE]: sessionToken() },
        passkeyOnly
      )
    ).toBeNull()
    const without: Record<string, string>[] = [{}, { [ROLE_COOKIE]: OWNER }]
    for (const cookies of without)
      for (const method of ["GET", "POST"])
        expect(
          (await call(method, "/proposals", cookies, passkeyOnly))?.status
        ).toBe(401)
  })

  it("lets nobody in with neither a role key nor sessions", async () => {
    const cookies = {
      [ROLE_COOKIE]: OWNER,
      [WEB_SESSION_COOKIE]: sessionToken(),
    }
    expect(
      (await call("GET", "/profile", cookies, createAdmission({})))?.status
    ).toBe(401)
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

  it("asks the gate nothing when a role cookie suffices or the token is not the gate's", async () => {
    let asked = 0
    const counting = admitting({
      ...sessionsThat("runs"),
      check: () => {
        asked += 1
        return Promise.resolve("runs")
      },
    })
    await call("PATCH", "/profile", { [ROLE_COOKIE]: OWNER }, counting)
    const forged = sessionToken({}, stranger.privateKey)
    await call("GET", "/profile", { [WEB_SESSION_COOKIE]: forged }, counting)
    expect(asked).toBe(0)
  })
})

describe("createSessionCheck", () => {
  it("invariant: asks the gate again within seconds, so a removed device is noticed", async () => {
    let time = 0
    let live = true
    let asked = 0
    const check = createSessionCheck(
      () => {
        asked += 1
        return Promise.resolve(live)
      },
      () => time
    )
    expect(await check("a")).toBe("runs")
    live = false
    time = SESSION_CHECK_MS - 1
    expect(await check("a")).toBe("runs")
    expect(asked).toBe(1)
    time = SESSION_CHECK_MS
    expect(await check("a")).toBe("ended")
    expect(SESSION_CHECK_MS).toBeLessThanOrEqual(5_000)
  })

  it("asks once for requests that arrive together, and for each session apart", async () => {
    const asked: string[] = []
    const check = createSessionCheck((token) => {
      asked.push(token)
      return Promise.resolve(token === "a")
    })
    expect(await Promise.all([check("a"), check("a"), check("b")])).toEqual([
      "runs",
      "runs",
      "ended",
    ])
    expect(asked).toEqual(["a", "b"])
  })

  it("does not know while the gate does not answer, and asks again at once", async () => {
    let up = false
    const check = createSessionCheck(() =>
      up ? Promise.resolve(true) : Promise.reject(new Error("gate down"))
    )
    expect(await check("a")).toBe("unknown")
    up = true
    expect(await check("a")).toBe("runs")
  })
})

describe("a gate that is older than core", () => {
  const missing = new GateRequestError(404, "not_found", "not found")

  it("is told apart from one that does not answer or refuses, once each time", async () => {
    let time = 0
    let answer = () => Promise.reject<boolean>(missing)
    let told = 0
    const check = createSessionCheck(
      () => answer(),
      () => time,
      () => (told += 1)
    )
    const next = () => {
      time += SESSION_CHECK_MS
      return check("a")
    }
    expect([await next(), await next(), told]).toEqual([
      "outdated",
      "outdated",
      1,
    ])
    answer = () => Promise.resolve(true)
    expect(await next()).toBe("runs")
    answer = () =>
      Promise.reject(new GateRequestError(400, "invalid_request", "no"))
    expect(await next()).toBe("unknown")
    answer = () => Promise.reject(missing)
    expect([await next(), told]).toEqual(["outdated", 2])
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

describe("the caller an admission names", () => {
  const admit = createAdmission({
    rolePublicKey: web.publicKey,
    sessions: sessionsThat("runs"),
    now: () => NOW,
  })
  const roleOf = async (cookie: string) => {
    const caller = await admit(
      new Request("http://127.0.0.1:8789/profile", { headers: { cookie } }),
      "/profile"
    )
    return caller instanceof Response ? caller.status : caller.role
  }

  it("is who the assertion or the session says", async () => {
    expect(await roleOf(`${ROLE_COOKIE}=${OWNER}`)).toBe("owner")
    expect(await roleOf(`${ROLE_COOKIE}=${ASSISTANT}`)).toBe("assistant")
    expect(await roleOf(`${WEB_SESSION_COOKIE}=${sessionToken()}`)).toBe(
      "owner"
    )
  })

  it("stays the assistant with a valid assistant cookie beside an owner session", async () => {
    expect(
      await roleOf(
        `${ROLE_COOKIE}=${ASSISTANT}; ${WEB_SESSION_COOKIE}=${sessionToken()}`
      )
    ).toBe("assistant")
  })

  it("is nobody for a forged or lapsed cookie", async () => {
    const forged = token({ role: "owner" }, stranger.privateKey)
    const lapsed = sessionToken({ exp: nowSeconds - 1 })
    expect(await roleOf(`${ROLE_COOKIE}=${forged}`)).toBe(401)
    expect(await roleOf(`${WEB_SESSION_COOKIE}=${lapsed}`)).toBe(401)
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
    jwt?: string,
    sessions?: GateSessions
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
      ...(sessions === undefined ? {} : { sessions }),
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

  it("serves a read to any role, and to nobody without one", async () => {
    expect((await send("GET", "/api/core/profile", live({}))).status).toBe(200)
    expect((await send("GET", "/api/core/profile")).status).toBe(401)
  })

  it("answers the health check to anyone, and says nothing in it", async () => {
    expect(await send("GET", "/api/core/healthz")).toEqual({
      status: 200,
      body: '{"ok":true}',
    })
  })

  it("fails the health check beside a gate that is older than core, and passes it beside any other", async () => {
    const health = async (state: SessionState) =>
      send("GET", "/api/core/healthz", undefined, sessionsThat(state))
    expect(await health("outdated")).toEqual({
      status: 503,
      body: JSON.stringify({
        error: { code: "gate_unavailable", message: HALF_UPDATED },
      }),
    })
    expect((await health("ended")).status).toBe(200)
  })
})

describe("core over HTTP with the gate's web session", () => {
  const open: CoreApi[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map((api) => api.close()))
  })

  async function patchProfile(
    cookie: string,
    sessions: GateSessions = sessionsThat("runs")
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
      sessions,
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

  it("serves an owner's change to the app that carries the gate's session", async () => {
    expect(await patchProfile(`${WEB_SESSION_COOKIE}=${live()}`)).toBe(200)
  })

  it("refuses the same change when the session is forged", async () => {
    expect(
      await patchProfile(`${WEB_SESSION_COOKIE}=${live({}, stranger)}`)
    ).toBe(401)
  })

  it("refuses the change when the gate's key is unavailable", async () => {
    expect(
      await patchProfile(`${WEB_SESSION_COOKIE}=${live()}`, {
        ...sessionsThat("runs"),
        key: () => Promise.resolve(null),
      })
    ).toBe(503)
  })
})
