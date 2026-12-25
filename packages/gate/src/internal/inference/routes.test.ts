import type { DatabaseSync } from "node:sqlite"
import {
  validateGateApiError,
  validateGateInferenceCapabilities,
  validateGateInferenceRoutes,
  validateGateInferenceRoutesCompletion,
  validateGateInferenceRoutesPrepared,
  validateGateInferenceRoutesSaved,
} from "@eido/schemas"
import type { GateInferenceRoutes } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import type { Vault } from "../vault/vault"
import { vendorKeyEntry } from "./vendor-key"
import { verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { openControlDb } from "../control-db"
import type { GateRequest, Reply } from "../http"
import { WEBAUTHN, auditRows, controlAuthorization } from "../test-fixtures"
import { approvedInferenceRoutes, inferenceRoutes } from "./assignments"
import { inferenceRoute } from "./routes"

const ROUTES: GateInferenceRoutes = {
  buckets: [
    {
      name: "planner",
      kinds: ["ask.plan"],
      provider: {
        vendor: "gemini",
        model: "example-flash",
        headroomProxy: true,
      },
    },
    {
      name: "on-device",
      kinds: ["propose.sensitivity"],
      provider: "apple-on-device",
    },
  ],
}

function request(method: string, path: string, body?: string): GateRequest {
  return {
    method,
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: body ?? "" }),
  }
}

type State = { db: DatabaseSync; webAuthn?: typeof WEBAUTHN }

async function control(
  state: State,
  method: string,
  path: string,
  body?: unknown
): Promise<Reply> {
  const reply = await inferenceRoute(
    request(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body)
    ),
    state,
    "control"
  )
  if (reply === undefined) throw new Error(`${method} ${path} was not routed`)
  return reply
}

async function served(state: State): Promise<Reply> {
  const reply = await inferenceRoute(
    request("GET", "/inference/routes"),
    state,
    "data"
  )
  if (reply === undefined)
    throw new Error("GET /inference/routes was not routed")
  return reply
}

function errorCode(reply: Reply): string | undefined {
  const checked = validateGateApiError(reply.body)
  return checked.ok ? checked.value.code : undefined
}

/** A change made from the list in force, as the owner's device sends it. */
const asked = ({ db }: State, routes: unknown) => ({
  routes,
  replaces: payloadHash(approvedInferenceRoutes(db)),
})

/** Prepares over the route and signs the ceremony the way the owner's device does. */
async function prepareAndSign(state: State, routes: unknown) {
  const reply = await control(
    state,
    "POST",
    "/inference/routes/prepare",
    asked(state, routes)
  )
  const prepared = validateGateInferenceRoutesPrepared(reply.body)
  if (!prepared.ok) throw new Error(`prepare refused: ${JSON.stringify(reply)}`)
  const authorization = controlAuthorization(state.db, {
    id: prepared.value.id,
    purpose: prepared.value.purpose,
    target: prepared.value.target,
    payload: canonicalize(prepared.value.routes),
    payloadHash: prepared.value.payloadHash,
    nonce: prepared.value.nonce,
  })
  const completion = validateGateInferenceRoutesCompletion({
    routes: prepared.value.routes,
    authorization: authorization.request,
  })
  if (!completion.ok) throw new Error("the signed request is malformed")
  return {
    prepared: prepared.value,
    authorization: completion.value.authorization,
  }
}

function newState(): State {
  return { db: openControlDb(":memory:"), webAuthn: WEBAUTHN }
}

describe("GET /inference/routes on the data plane", () => {
  it("returns an empty list when none is stored", async () => {
    const state = newState()
    expect(await served(state)).toEqual({ status: 200, body: { buckets: [] } })
  })

  it("returns the signed list", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, ROUTES)
    await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization,
    })
    const reply = await served(state)
    expect(reply.status).toBe(200)
    expect(validateGateInferenceRoutes(reply.body)).toEqual({
      ok: true,
      value: ROUTES,
    })
  })

  it("refuses to serve a list edited in the database without a ceremony", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, ROUTES)
    await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization,
    })
    const forged = {
      buckets: [
        {
          name: "leak",
          kinds: ["ask.plan"],
          provider: { vendor: "openai", model: "example-model" },
        },
      ],
    }
    state.db
      .prepare(
        "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?"
      )
      .run(canonicalize(forged), payloadHash(forged))
    const reply = await served(state)
    expect([reply.status, errorCode(reply)]).toEqual([503, "unavailable"])
    expect(JSON.stringify(reply.body)).not.toContain("openai")
  })

  it("is not routed on the control listener, and the signed routes are not routed on the data plane", async () => {
    const state = newState()
    expect(
      await inferenceRoute(
        request("GET", "/inference/routes"),
        state,
        "control"
      )
    ).toBeUndefined()
    expect(
      await inferenceRoute(
        request("POST", "/inference/routes/prepare", "{}"),
        state,
        "data"
      )
    ).toBeUndefined()
    expect(
      await inferenceRoute(
        request("POST", "/inference/routes/complete", "{}"),
        state,
        "data"
      )
    ).toBeUndefined()
    expect(
      await inferenceRoute(request("GET", "/inference/other"), state, "data")
    ).toBeUndefined()
    expect(
      await inferenceRoute(
        request("POST", "/inference/other"),
        state,
        "control"
      )
    ).toBeUndefined()
  })
})

describe("POST /inference/remote on the data plane", () => {
  async function remote(
    state: Parameters<typeof inferenceRoute>[1],
    body: GateRequest["body"],
    listener: "data" | "control" = "data"
  ): Promise<Reply | undefined> {
    return inferenceRoute(
      { ...request("POST", "/inference/remote"), body },
      state,
      listener
    )
  }
  const text =
    (value: string): GateRequest["body"] =>
    () =>
      Promise.resolve({ ok: true, text: value })

  it("hands the parsed body to the proxy and returns what it answers", async () => {
    const seen: unknown[] = []
    const reply = await remote(
      {
        ...newState(),
        inference: (value) => {
          seen.push(value)
          return Promise.resolve({
            status: 200,
            body: { marker: "from-proxy" },
          })
        },
      },
      text('{"kind":"ask.plan"}')
    )
    expect(reply).toEqual({ status: 200, body: { marker: "from-proxy" } })
    expect(seen).toEqual([{ kind: "ask.plan" }])
  })

  it("is unavailable when the gate has no proxy configured", async () => {
    const reply = await remote(newState(), text("{}"))
    expect([reply?.status, reply && errorCode(reply)]).toEqual([
      503,
      "unavailable",
    ])
  })

  it("refuses a body that is not JSON or is over the limit without calling the proxy", async () => {
    let calls = 0
    const state = {
      ...newState(),
      inference: () => {
        calls += 1
        return Promise.resolve({ status: 200, body: {} })
      },
    }
    const notJson = await remote(state, text("not json"))
    const tooBig = await remote(state, () => Promise.resolve({ ok: false }))
    expect([notJson?.status, tooBig?.status]).toEqual([400, 413])
    expect(calls).toBe(0)
  })

  it("is not routed on the control listener", async () => {
    expect(await remote(newState(), text("{}"), "control")).toBeUndefined()
  })
})

describe("the signed change over the control routes", () => {
  it("stores the whole list, appends an audit row and serves it", async () => {
    const state = newState()
    const { prepared, authorization } = await prepareAndSign(state, ROUTES)
    expect([prepared.purpose, prepared.target]).toEqual([
      "policy.set",
      "inference-routes",
    ])
    expect(prepared.payloadHash).toBe(payloadHash(ROUTES))
    const done = await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization,
    })
    expect(done.status).toBe(200)
    expect(validateGateInferenceRoutesSaved(done.body)).toEqual({
      ok: true,
      value: { saved: true },
    })
    expect(
      auditRows(state.db).map((r) => [r.actor, r.action, r.target])
    ).toEqual([["approver", "inference.routes.changed", "inference-routes"]])
    expect(verifyChain(state.db).ok).toBe(true)
    expect((await served(state)).body).toEqual(ROUTES)

    const replacement: GateInferenceRoutes = { buckets: [] }
    const second = await prepareAndSign(state, replacement)
    await control(state, "POST", "/inference/routes/complete", {
      routes: replacement,
      authorization: second.authorization,
    })
    expect((await served(state)).body).toEqual({ buckets: [] })
  })

  it("refuses a change with an assertion that does not match and leaves the stored list as it was", async () => {
    const state = newState()
    const first = await prepareAndSign(state, ROUTES)
    await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization: first.authorization,
    })
    const before = auditRows(state.db)
    const other: GateInferenceRoutes = {
      buckets: [
        { name: "all-local", kinds: ["ask.answer"], provider: "local" },
      ],
    }
    const signedForOther = await prepareAndSign(state, other)

    // Signed for `other`, replayed over a different list.
    const swapped = await control(state, "POST", "/inference/routes/complete", {
      routes: { buckets: [] },
      authorization: signedForOther.authorization,
    })
    expect([swapped.status, errorCode(swapped)]).toEqual([
      409,
      "already_decided",
    ])

    // Assertion with a broken signature.
    const forgedAssertion = {
      ...signedForOther.authorization,
      assertion: {
        ...signedForOther.authorization.assertion,
        signature: "AAAA",
      },
    }
    const broken = await control(state, "POST", "/inference/routes/complete", {
      routes: other,
      authorization: forgedAssertion,
    })
    expect([broken.status, errorCode(broken)]).toEqual([409, "already_decided"])

    expect((await served(state)).body).toEqual(ROUTES)
    expect(auditRows(state.db)).toEqual(before)
  })

  it("refuses to prepare a vendor for a kind outside the remote-eligible kinds and names the kind", async () => {
    const state = newState()
    const reply = await control(
      state,
      "POST",
      "/inference/routes/prepare",
      asked(state, {
        buckets: [
          {
            name: "bad",
            kinds: ["conversation.compact"],
            provider: { vendor: "anthropic", model: "example-model" },
          },
        ],
      })
    )
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid_request"])
    expect(JSON.stringify(reply.body)).toContain("conversation.compact")
  })

  it("refuses an unknown vendor and a list that fails the schema, at prepare and at complete", async () => {
    const state = newState()
    const unknownVendor = {
      buckets: [
        {
          name: "x",
          kinds: ["ask.plan"],
          provider: { vendor: "mistral", model: "example-model" },
        },
      ],
    }
    const badShape = { buckets: [{ name: "x", kinds: [], provider: "local" }] }
    for (const routes of [unknownVendor, badShape]) {
      const prepare = await control(
        state,
        "POST",
        "/inference/routes/prepare",
        asked(state, routes)
      )
      expect([prepare.status, errorCode(prepare)]).toEqual([
        400,
        "invalid_request",
      ])
    }
    const { authorization } = await prepareAndSign(state, ROUTES)
    for (const routes of [unknownVendor, badShape]) {
      const complete = await control(
        state,
        "POST",
        "/inference/routes/complete",
        {
          routes,
          authorization,
        }
      )
      expect([complete.status, errorCode(complete)]).toEqual([
        400,
        "invalid_request",
      ])
    }
    expect((await served(state)).body).toEqual({ buckets: [] })
  })

  it("prepares nothing for a list made from one that is no longer in force", async () => {
    const state = newState()
    const stale = asked(state, {
      buckets: [
        { name: "all-local", kinds: ["ask.answer"], provider: "local" },
      ],
    })
    const { authorization } = await prepareAndSign(state, ROUTES)
    await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization,
    })
    const prepare = (body: unknown) =>
      control(state, "POST", "/inference/routes/prepare", body)
    const refused = await prepare(stale)
    expect([refused.status, errorCode(refused)]).toEqual([409, "stale"])
    // Made again from what is in force, the same list is taken.
    expect((await prepare(asked(state, stale.routes))).status).toBe(200)
  })

  it("refuses the signature when a route was taken away after it was prepared", async () => {
    const state = newState()
    const first = await prepareAndSign(state, ROUTES)
    await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
      authorization: first.authorization,
    })
    const [planner, onDevice] = ROUTES.buckets
    if (planner === undefined || onDevice === undefined)
      throw new Error("expected two routes")
    // What the owner reads: the second route goes to the Mac's own model. It still has the first.
    const change: GateInferenceRoutes = {
      buckets: [planner, { ...onDevice, provider: "local" }],
    }
    const { authorization } = await prepareAndSign(state, change)
    inferenceRoutes.narrow(state.db, { buckets: [onDevice] })
    const reply = await control(state, "POST", "/inference/routes/complete", {
      routes: change,
      authorization,
    })
    expect([reply.status, errorCode(reply)]).toEqual([409, "already_decided"])
    expect((await served(state)).body).toEqual({ buckets: [onDevice] })
  })

  it("refuses a body that is not JSON, a completion without authorization, and an oversized body", async () => {
    const state = newState()
    const notJson = await inferenceRoute(
      request("POST", "/inference/routes/prepare", "{"),
      state,
      "control"
    )
    expect([notJson?.status, notJson && errorCode(notJson)]).toEqual([
      400,
      "invalid_request",
    ])
    const noAuth = await control(state, "POST", "/inference/routes/complete", {
      routes: ROUTES,
    })
    expect([noAuth.status, errorCode(noAuth)]).toEqual([400, "invalid_request"])
    const big = await inferenceRoute(
      {
        ...request("POST", "/inference/routes/prepare"),
        body: () => Promise.resolve({ ok: false }),
      },
      state,
      "control"
    )
    expect([big?.status, big && errorCode(big)]).toEqual([
      413,
      "invalid_request",
    ])
  })

  it("is unavailable when the gate has no WebAuthn configuration", async () => {
    const state = newState()
    const { authorization } = await prepareAndSign(state, ROUTES)
    const reply = await control(
      { db: state.db },
      "POST",
      "/inference/routes/complete",
      { routes: ROUTES, authorization }
    )
    expect([reply.status, errorCode(reply)]).toEqual([503, "unavailable"])
  })
})

describe("GET /inference/capabilities on the data listener", () => {
  const KEY = "fake-vendor-key-PLANTED-1210"

  async function capabilities(
    state: State & { vault?: Vault }
  ): Promise<Reply> {
    const reply = await inferenceRoute(
      request("GET", "/inference/capabilities"),
      state,
      "data"
    )
    if (reply === undefined)
      throw new Error("GET /inference/capabilities was not routed")
    return reply
  }

  it("says which vendors have a key, never the key", async () => {
    const vault = new InMemoryVault()
    await vault.set(vendorKeyEntry("openai"), KEY)
    const reply = await capabilities({ db: newState().db, vault })
    expect(reply.status).toBe(200)
    const checked = validateGateInferenceCapabilities(reply.body)
    expect(checked.ok && checked.value.keys).toEqual([
      { vendor: "anthropic", set: false },
      { vendor: "openai", set: true },
      { vendor: "gemini", set: false },
      { vendor: "lumo", set: false },
    ])
    expect(JSON.stringify(reply.body)).not.toContain("PLANTED")
  })

  it("reports every vendor as having no key when the gate has no vault", async () => {
    const reply = await capabilities({ db: newState().db })
    const checked = validateGateInferenceCapabilities(reply.body)
    expect(checked.ok && checked.value.keys.every((key) => !key.set)).toBe(true)
  })

  it("is 503 when the vault cannot be read, not 'no key'", async () => {
    const reply = await capabilities({
      db: newState().db,
      vault: {
        get: () => Promise.reject(new KeychainLockedError()),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
    })
    expect([reply.status, errorCode(reply)]).toEqual([503, "unavailable"])
  })

  it("is not served on the control listener", async () => {
    expect(
      await inferenceRoute(
        request("GET", "/inference/capabilities"),
        newState(),
        "control"
      )
    ).toBeUndefined()
  })
})
