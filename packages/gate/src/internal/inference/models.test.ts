import type { DatabaseSync } from "node:sqlite"
import {
  CLOSED_RULES,
  validateGateApiError,
  validateGateInferenceCapabilities,
} from "@eido/schemas"
import type { GateInferenceCapabilities, InferenceVendor } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { guardedGate } from "../access/guarded.test-support"
import type { GuardedGate } from "../access/guarded.test-support"
import type { VendorAnswer } from "../health/seen"
import type { GateRequest, Reply } from "../http"
import { auditRows } from "../test-fixtures"
import { oldRoutes } from "./ended"
import {
  dismissInferenceEnded,
  getInferenceCapabilities,
  listInferenceModels,
  LISTS_PER_HOUR,
  outsideModel,
  setInferenceModel,
} from "./models"

const KEY = "fake-vendor-key-0002"

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

const posted = (body: unknown): GateRequest => ({
  method: "POST",
  path: "/inference/model",
  query: new URLSearchParams(),
  headers: { host: "gate.example.invalid" },
  body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
})

async function capabilities(
  db: DatabaseSync
): Promise<GateInferenceCapabilities> {
  const reply = await getInferenceCapabilities({ db })
  const checked = validateGateInferenceCapabilities(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const actionsOf = (action: string) =>
  auditRows(gate.db).filter((row) => row.action === action)

/** Picks a model of a provider that lists these, or answers so, and says how often it was asked. */
async function pick(
  body: unknown,
  answer: () => Response | Promise<Response> = () =>
    Response.json({
      data: [
        { id: "example-small" },
        { id: "example-large" },
        { id: "example-search-preview" },
      ],
    }),
  key = KEY
) {
  let asked = 0
  const reply = await setInferenceModel(
    posted(body),
    {
      db: gate.db,
      vendorKey: () => Promise.resolve(key === "" ? undefined : key),
    },
    () => {
      asked++
      return Promise.resolve(answer())
    }
  )
  return { reply, asked }
}

describe("the model of each provider", () => {
  it("is none until the owner picks one, and then the one they picked last", async () => {
    expect(outsideModel(gate.db, "openai")).toBeUndefined()
    for (const model of ["example-small", "example-large"]) {
      const body = { vendor: "openai", model }
      expect((await pick(body)).reply).toEqual({ status: 200, body })
    }
    expect(outsideModel(gate.db, "openai")).toBe("example-large")
    expect((await capabilities(gate.db)).providers).toContainEqual({
      vendor: "openai",
      key: false,
      model: "example-large",
    })
    expect(actionsOf("inference.model.set")).toMatchObject([
      { actor: "owner", target: "openai" },
      { actor: "owner", target: "openai" },
    ])
  })

  it("starts with a clean slate for the doctor, of that provider alone", async () => {
    const vendors = new Map<InferenceVendor, VendorAnswer>([
      ["openai", "no_such_model"],
      ["gemini", "failed"],
    ])
    await setInferenceModel(
      posted({ vendor: "openai", model: "example-small" }),
      {
        db: gate.db,
        vendorKey: () => Promise.resolve(KEY),
        seen: { vendors },
      },
      () => Promise.resolve(Response.json({ data: [{ id: "example-small" }] }))
    )
    expect([...vendors]).toEqual([["gemini", "failed"]])
  })

  it.each([
    { vendor: "openai", model: "../v1/files" },
    { vendor: "openai", model: "a?key=b" },
    { vendor: "openai", model: "" },
    { vendor: "elsewhere", model: "example" },
    { vendor: "openai" },
    // Listed, but it would turn the owner's words into a query.
    { vendor: "openai", model: "example-search-preview" },
    { vendor: "openai", model: "Example-Deep-Research" },
  ])("is refused as %j, with nobody asked", async (body) => {
    const { reply, asked } = await pick(body)
    expect(reply).toMatchObject({
      status: 400,
      body: { code: "invalid_request" },
    })
    expect(asked).toBe(0)
    expect(outsideModel(gate.db, "openai")).toBeUndefined()
  })

  it.each<
    [string, (() => Response | Promise<Response>) | undefined, object, string?]
  >([
    [
      "the provider does not list it for this key",
      undefined,
      { status: 400, body: { code: "invalid_request" } },
    ],
    [
      "there is no key",
      undefined,
      { status: 409, body: { code: "unavailable" } },
      "",
    ],
    [
      "the provider refuses the key",
      () => new Response("{}", { status: 401 }),
      { status: 502, body: { code: "remote_failed", reason: "key_refused" } },
    ],
    [
      "the provider does not answer",
      () => Promise.reject(new DOMException("slow", "TimeoutError")),
      { status: 504, body: { code: "remote_failed", reason: "timeout" } },
    ],
    [
      "the provider answers with no list",
      () => Response.json({ other: [] }),
      { status: 502, body: { code: "remote_failed", reason: "invalid_reply" } },
    ],
  ])(
    "invariant: a session alone sets none when %s",
    async (_, answer, refused, key) => {
      const body = { vendor: "openai", model: "example-made-up" }
      const { reply } = await pick(body, answer, key)
      expect(reply).toMatchObject(refused)
      expect(validateGateApiError(reply.body).ok).toBe(true)
      expect(outsideModel(gate.db, "openai")).toBeUndefined()
      expect(actionsOf("inference.model.set")).toEqual([])
    }
  )

  it("is none when the one stored searches the web", () => {
    gate.db.exec(
      "INSERT INTO outside_models VALUES ('openai', 'example-search-preview')"
    )
    expect(outsideModel(gate.db, "openai")).toBeUndefined()
  })
})

describe("the list a provider gives", () => {
  const LISTS: Record<InferenceVendor, unknown> = {
    anthropic: { data: [{ id: "example-b" }, { id: "example-a" }] },
    openai: { data: [{ id: "example-b" }, { id: "example-a" }, { no: 1 }] },
    lumo: { data: [{ id: "example-a" }, { id: "example-b" }] },
    gemini: {
      models: [{ name: "models/example-b" }, { name: "models/example-a" }],
    },
  }

  async function list(vendor: InferenceVendor, answer: Response, key = KEY) {
    const seen: { url: string; init: RequestInit | undefined }[] = []
    const reply: Reply = await listInferenceModels(
      posted({ vendor }),
      {
        db: gate.db,
        vendorKey: () => Promise.resolve(key === "" ? undefined : key),
      },
      (input, init) => {
        seen.push({
          url: input instanceof Request ? input.url : String(input),
          init,
        })
        return Promise.resolve(answer)
      }
    )
    return { reply, seen }
  }

  it.each([
    ["anthropic", "https://api.anthropic.com/v1/models?limit=1000"],
    ["openai", "https://api.openai.com/v1/models"],
    ["lumo", "https://lumo-api.proton.me/v1/models"],
    [
      "gemini",
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    ],
  ] as const)("is read from %s with the key alone", async (vendor, url) => {
    const { reply, seen } = await list(vendor, Response.json(LISTS[vendor]))
    expect(reply).toEqual({
      status: 200,
      body: { vendor, models: ["example-a", "example-b"] },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe(url)
    expect(seen[0]?.init).toMatchObject({ method: "GET", redirect: "error" })
    expect(seen[0]?.init?.body).toBeUndefined()
    expect(JSON.stringify(reply)).not.toContain(KEY)
  })

  it("leaves out a name that could not be asked for, and models that search the web", async () => {
    const { reply } = await list(
      "openai",
      Response.json({
        data: [
          { id: "../../files" },
          { id: "example-a" },
          { id: "example-search-preview" },
          { id: "example-deep-research" },
        ],
      })
    )
    expect(reply.body).toEqual({ vendor: "openai", models: ["example-a"] })
  })

  it("asks nobody without a key", async () => {
    const { reply, seen } = await list(
      "openai",
      Response.json(LISTS.openai),
      ""
    )
    expect(reply.status).toBe(409)
    expect(seen).toEqual([])
    expect(actionsOf("inference.models.listed")).toEqual([])
  })

  it.each([
    [new Response("{}", { status: 401 }), "key_refused"],
    [new Response("{}", { status: 403 }), "key_refused"],
    [new Response("{}", { status: 500 }), "vendor_error"],
    [new Response("no"), "invalid_reply"],
    [Response.json({ other: [] }), "invalid_reply"],
  ])("says why there is none: %#", async (answer, reason) => {
    expect((await list("openai", answer)).reply).toMatchObject({
      status: 502,
      body: { code: "remote_failed", reason },
    })
  })

  it("is written down each time, since the key goes out, and asked for only so often", async () => {
    for (let i = 0; i < LISTS_PER_HOUR; i++)
      await list(i % 2 === 0 ? "openai" : "lumo", Response.json(LISTS.lumo))
    expect(actionsOf("inference.models.listed")).toHaveLength(LISTS_PER_HOUR)
    const { reply, seen } = await list("gemini", Response.json(LISTS.gemini))
    expect(reply).toMatchObject({
      status: 429,
      body: { code: "remote_refused", reason: "rate_limited" },
    })
    expect(seen).toEqual([])
    expect(
      (await pick({ vendor: "openai", model: "example-small" })).asked
    ).toBe(0)
    expect(actionsOf("inference.models.listed")).toHaveLength(LISTS_PER_HOUR)
  })
})

describe("the signed routes from before the access rules", () => {
  const routes = {
    buckets: [
      { name: "mac", kinds: ["digest.summarize"], provider: "local" as const },
      {
        name: "mail",
        kinds: ["digest.summarize"],
        provider: { vendor: "lumo", model: "example" },
      },
      {
        name: "plans",
        kinds: ["ask.plan"],
        provider: "local" as const,
        escalateTo: [
          "apple-on-device" as const,
          { vendor: "openai", model: "example" },
        ],
      },
    ],
  }

  const LISTED = [
    { name: "mail", to: ["lumo"], mail: true },
    { name: "plans", to: ["apple", "openai"], mail: false },
  ]
  const ended = async () => (await capabilities(gate.db)).ended

  it("open nothing, and are listed until the owner clears the list, whatever rules they sign", async () => {
    gate.set(oldRoutes, routes)
    expect(await ended()).toEqual(LISTED)
    gate.open({ ...CLOSED_RULES, dial: 1 })
    expect(await ended()).toEqual(LISTED)
    for (let i = 0; i < 2; i++)
      expect(await dismissInferenceEnded({ db: gate.db })).toMatchObject({
        status: 200,
        body: { ended: [] },
      })
    expect(actionsOf("inference.ended.dismissed")).toMatchObject([
      { actor: "owner" },
    ])
    gate.stop()
    gate.start()
    expect(await ended()).toEqual([])
  })

  it("leave out those the owner had already taken off the list", async () => {
    gate.set(oldRoutes, routes)
    oldRoutes.narrow(gate.db, { buckets: routes.buckets.slice(0, 2) })
    expect(await ended()).toEqual(LISTED.slice(0, 1))
  })

  it("are not shown when they are not the ones the owner signed", async () => {
    gate.set(oldRoutes, routes)
    gate.db.exec(
      `UPDATE approved_inference_routes SET payload_json = '{"buckets":[]}'`
    )
    expect((await capabilities(gate.db)).ended).toEqual([])
  })
})
