import type { GateInferenceRoutes } from "@eido/schemas"
import { describe, expect, it } from "vitest"
import { openControlDb } from "../control-db"
import {
  readShippedSensitivity,
  SENSITIVITY_DEFAULT_PATH,
} from "../sensitivity"
import { controlAuthorization } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { prepareInferenceRoutes, setInferenceRoutes } from "./assignments"
import { createRemoteInference } from "./proxy"
import { vendorKeyEntry } from "./vendor-key"

// The one path on which mail may leave the Mac (ADR 0012, Lumo amendment), with the sensitivity
// rules the gate ships. Synthetic people and mail, a fake Lumo, no network.

const KEY = "fake-lumo-key-0001"
const LUMO = { vendor: "lumo", model: "lumo-example" } as const
const MAIL_BUCKET: GateInferenceRoutes = {
  buckets: [
    {
      name: "proton mail",
      kinds: ["digest.summarize"],
      sources: ["proton-mail"],
      provider: LUMO,
    },
  ],
}
const SECRETS = [
  "Dana",
  "Reyes",
  "dana.reyes@example.com",
  "555-010-4477",
  "https://example.com/quote/991",
]
const MAIL =
  "Dana Reyes <dana.reyes@example.com> wrote: the roof quote is at https://example.com/quote/991. Call 555-010-4477."

const request = (content = MAIL) => ({
  kind: "digest.summarize",
  system: "Summarize the section.",
  messages: [{ role: "user", content }],
  vendor: "lumo",
  jsonSchema: { type: "object" },
  origin: { source: "proton-mail", names: ["dana reyes"] },
})

function rig(
  routes: GateInferenceRoutes | undefined = MAIL_BUCKET,
  answer: (sent: string) => unknown = (sent) => ({
    choices: [{ message: { content: JSON.stringify({ echo: sent }) } }],
  })
) {
  const db = openControlDb(":memory:")
  if (routes !== undefined)
    setInferenceRoutes(
      db,
      routes,
      controlAuthorization(db, prepareInferenceRoutes(db, routes))
    )
  const vault = new InMemoryVault()
  const sent: string[] = []
  const logged: string[] = []
  const call = createRemoteInference({
    db,
    vault,
    sensitivity: () => readShippedSensitivity(SENSITIVITY_DEFAULT_PATH),
    headroom: { kind: "tcp", host: "127.0.0.1", port: 1 },
    log: (...entry) => logged.push(JSON.stringify(entry)),
    fetch: (_input, init) => {
      const body = typeof init?.body === "string" ? init.body : ""
      sent.push(body)
      const parsed: unknown = JSON.parse(body)
      const messages: unknown = Reflect.get(Object(parsed), "messages")
      const last: unknown = Array.isArray(messages) ? messages.at(-1) : {}
      return Promise.resolve(
        Response.json(answer(String(Reflect.get(Object(last), "content"))))
      )
    },
  })
  const records = () => db.prepare("SELECT * FROM inference_remote_calls").all()
  return { db, vault, sent, logged, call, records }
}

async function keyed(...args: Parameters<typeof rig>) {
  const rigged = rig(...args)
  await rigged.vault.set(vendorKeyEntry("lumo"), KEY)
  return rigged
}

describe("a Proton mail summary", () => {
  it("is refused with no signed list, and nothing is sent", async () => {
    const off = rig({ buckets: [] })
    await off.vault.set(vendorKeyEntry("lumo"), KEY)
    expect(await off.call(request())).toMatchObject({
      status: 403,
      body: { code: "remote_refused", reason: "no_assignment" },
    })
    expect(off.sent).toEqual([])
  })

  it("reaches Lumo with labels in place of every identifying detail", async () => {
    const rigged = await keyed()
    const reply = await rigged.call(request())
    expect(reply.status).toBe(200)
    expect(rigged.sent).toHaveLength(1)
    for (const secret of SECRETS) expect(rigged.sent[0]).not.toContain(secret)
    expect(rigged.sent[0]).toContain("the roof quote is at LINK_")
    // The names and the source are the gate's to use, never the vendor's to see.
    expect(rigged.sent[0]).not.toContain("origin")
    expect(rigged.sent[0]).not.toContain("proton-mail")
  })

  it("puts the details back in the reply, inside the gate", async () => {
    const rigged = await keyed()
    const { body } = await rigged.call(request())
    expect(JSON.parse(String(Reflect.get(Object(body), "text")))).toEqual({
      echo: MAIL,
    })
  })

  it("keeps the mail, the details and the labels out of the audit and the log", async () => {
    const rigged = await keyed()
    await rigged.call(request())
    const kept = JSON.stringify([
      rigged.records(),
      rigged.db.prepare("SELECT * FROM audit_log").all(),
      rigged.logged,
    ])
    for (const secret of [...SECRETS, "roof", KEY])
      expect(kept).not.toContain(secret)
    expect(kept).not.toMatch(/(?:PERSON|EMAIL|LINK|PHONE)_[A-Z]{6}/)
    expect(kept).toContain('"vendor":"lumo"')
  })

  it("records no token count when Lumo reports none, rather than a guess", async () => {
    const rigged = await keyed()
    const { body } = await rigged.call(request())
    expect(body).not.toHaveProperty("inputTokens")
    expect(body).not.toHaveProperty("outputTokens")
    expect(rigged.records()).toEqual([
      expect.objectContaining({
        outcome: "ok",
        input_tokens: null,
        output_tokens: null,
      }),
    ])
  })

  it.each([
    ["health", "The biopsy is on Friday."],
    ["legal", "The lawsuit was filed."],
    ["money", "The payroll run failed."],
  ])("stays on the Mac when it uses a %s word", async (_, text) => {
    const rigged = await keyed()
    expect(await rigged.call(request(text))).toMatchObject({
      body: { code: "remote_refused", reason: "sensitive" },
    })
    expect(rigged.sent).toEqual([])
  })

  it("is refused over the size of one section, and over the hourly limit", async () => {
    const rigged = await keyed()
    expect(await rigged.call(request("x ".repeat(13_000)))).toMatchObject({
      status: 413,
      body: { reason: "too_large" },
    })
    for (let i = 0; i < 60; i += 1) await rigged.call(request("hello there"))
    expect(await rigged.call(request("hello there"))).toMatchObject({
      status: 429,
      body: { reason: "rate_limited" },
    })
    expect(rigged.sent).toHaveLength(60)
  })
})

describe("a password or a sign-in code in Proton mail", () => {
  it.each([
    ["The wifi password is Maple7Lantern.", "Maple7Lantern"],
    ["Password: correct horse battery", "correct horse"],
    ["Your sign-in code is 482913.", "482913"],
    ["Your code: QK7PZW", "QK7PZW"],
    ["The password is $500k", "500k"],
    ["Log in at https://example.com/in?t=Zk39dkQ82hdkQ81hdk", "Zk39dkQ82"],
  ])(
    "invariant: never reaches Lumo, masked or refused: %s",
    async (text, secret) => {
      const rigged = await keyed()
      const reply = await rigged.call(request(`Hello there. ${text}`))
      expect(rigged.sent.join()).not.toContain(secret)
      if (reply.status !== 200)
        expect(reply.body).toMatchObject({ reason: "sensitive" })
    }
  )
})

describe("everything that is not a Proton mail summary", () => {
  it("is refused for the same kind with no origin", async () => {
    const rigged = await keyed()
    const { kind, system, messages, vendor } = request()
    expect(await rigged.call({ kind, system, messages, vendor })).toMatchObject(
      {
        status: 403,
        body: { reason: "kind_not_eligible" },
      }
    )
    expect(rigged.sent).toEqual([])
  })

  it.each(["gmail", "messages", "files", "simplefin"])(
    "is refused for a source called %s",
    async (source) => {
      const rigged = await keyed()
      expect(
        await rigged.call({ ...request(), origin: { source, names: [] } })
      ).toMatchObject({ status: 400 })
      expect(rigged.sent).toEqual([])
    }
  )

  it.each([
    "ask.plan",
    "ask.answer",
    "conversation.compact",
    "propose.intents",
  ])("is refused for %s that claims a Proton origin", async (kind) => {
    const rigged = await keyed({
      buckets: [
        ...MAIL_BUCKET.buckets,
        { name: "plan", kinds: ["ask.plan"], provider: LUMO },
      ],
    })
    expect(await rigged.call({ ...request(), kind })).toMatchObject({
      status: 403,
      body: { reason: "kind_not_eligible" },
    })
    expect(rigged.sent).toEqual([])
  })

  it("does not let mail reach another vendor's bucket", async () => {
    const rigged = await keyed({
      buckets: [
        {
          name: "plan",
          kinds: ["ask.plan"],
          provider: { vendor: "openai", model: "example-model" },
        },
      ],
    })
    await rigged.vault.set(vendorKeyEntry("openai"), KEY)
    expect(await rigged.call(request())).toMatchObject({
      body: { reason: "no_assignment" },
    })
    expect(rigged.sent).toEqual([])
  })
})

describe("Lumo's wire format", () => {
  it("asks for JSON and caps the reply with the parameter Lumo takes", async () => {
    const rigged = await keyed()
    await rigged.call({ ...request(), maxTokens: 300 })
    expect(JSON.parse(rigged.sent[0] ?? "{}")).toMatchObject({
      model: "lumo-example",
      max_tokens: 300,
      response_format: { type: "json_object" },
    })
    expect(rigged.sent[0]).not.toContain("max_completion_tokens")
  })

  it.each([
    ["no choices", {}],
    ["an empty list", { choices: [] }],
    ["no message", { choices: [{}] }],
    ["content that is not text", { choices: [{ message: { content: [] } }] }],
  ])("refuses a reply with %s", async (_, body) => {
    const rigged = await keyed(MAIL_BUCKET, () => body)
    expect(await rigged.call(request())).toMatchObject({
      status: 502,
      body: { code: "remote_failed", reason: "invalid_reply" },
    })
  })
})
