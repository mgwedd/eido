import { createHash } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { validateGateApiError } from "@eido/schemas"
import type { GateInferenceRoutes } from "@eido/schemas"
import { afterEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "../audit"
import { canonicalize } from "../canonical"
import { openControlDb } from "../control-db"
import type { Reply } from "../http"
import type { SensitivityConfig } from "../sensitivity"
import { auditRows, controlAuthorization } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { prepareInferenceRoutes, setInferenceRoutes } from "./assignments"
import type { HeadroomAddress } from "./headroom"
import {
  closedPort,
  fakeHeadroom,
  type FakeHeadroom,
} from "./headroom.test-support"
import { createRemoteInference } from "./proxy"
import { vendorKeyEntry } from "./vendor-key"

// Everything here is synthetic: invented keys and text, no network. The vendor is an injected
// fetch that records the request; Headroom is a stand-in HTTP server on loopback.

const KEY = "fake-vendor-key-0001"
const PROMPT = "lorem-prompt-ipsum-dolor-1"
const SYSTEM = "lorem-system-sit-amet-2"
const REPLY_TEXT = "lorem-reply-consectetur-3"

const SENSITIVITY: SensitivityConfig = {
  version: 1,
  patterns: {},
  terms: { medical: ["diagnosis-lorem"] },
}

type VendorName = "anthropic" | "openai" | "gemini" | "lumo"

const VENDOR_REPLY: Record<VendorName, (text: string) => unknown> = {
  anthropic: (text) => ({
    content: [{ type: "text", text }],
    usage: { input_tokens: 11, output_tokens: 7 },
  }),
  openai: (text) => ({
    choices: [{ message: { role: "assistant", content: text } }],
    usage: { prompt_tokens: 11, completion_tokens: 7 },
  }),
  gemini: (text) => ({
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
  }),
  lumo: (text) => ({
    choices: [{ message: { role: "assistant", content: text } }],
    usage: { prompt_tokens: 11, completion_tokens: 7 },
  }),
}

function routesFor(
  vendor: VendorName,
  extra: { headroomProxy?: boolean; maxInputTokens?: number } = {}
): GateInferenceRoutes {
  return {
    buckets: [
      {
        name: "planner",
        kinds: ["ask.plan"],
        ...(extra.maxInputTokens === undefined
          ? {}
          : { maxInputTokens: extra.maxInputTokens }),
        provider: {
          vendor,
          model: "example-model",
          ...(extra.headroomProxy === undefined
            ? {}
            : { headroomProxy: extra.headroomProxy }),
        },
      },
    ],
  }
}

function signedSet(db: DatabaseSync, routes: GateInferenceRoutes): void {
  const prepared = prepareInferenceRoutes(db, routes)
  setInferenceRoutes(db, routes, controlAuthorization(db, prepared))
}

type Sent = { url: string; headers: Record<string, string>; body: string }

type Rig = {
  db: DatabaseSync
  vault: InMemoryVault
  sent: Sent[]
  logged: string[]
  call: (body: unknown) => Promise<Reply>
}

type RigOptions = {
  routes?: GateInferenceRoutes
  key?: boolean
  vendorReply?: (vendor: VendorName) => Response | Promise<Response>
  headroom?: HeadroomAddress
  now?: () => number
  timeoutMs?: number
}

const ANY_MS: unknown = expect.any(Number)

const REQUEST = {
  kind: "ask.plan",
  system: SYSTEM,
  messages: [{ role: "user", content: PROMPT }],
  vendor: "anthropic",
}

function rig(options: RigOptions = {}): Rig {
  const db = openControlDb(":memory:")
  const routes = options.routes ?? routesFor("anthropic")
  if (routes.buckets.length > 0) signedSet(db, routes)
  const vault = new InMemoryVault()
  const sent: Sent[] = []
  const logged: string[] = []
  const fetchVendor = vi.fn<typeof fetch>((input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const headers = new Headers(init?.headers)
    sent.push({
      url,
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === "string" ? init.body : "",
    })
    const vendor: VendorName = url.includes("anthropic")
      ? "anthropic"
      : url.includes("openai")
        ? "openai"
        : url.includes("lumo")
          ? "lumo"
          : "gemini"
    return Promise.resolve(
      options.vendorReply?.(vendor) ??
        Response.json(VENDOR_REPLY[vendor](REPLY_TEXT))
    )
  })
  const call = createRemoteInference({
    db,
    vault,
    sensitivity: () => SENSITIVITY,
    headroom: options.headroom ?? { kind: "tcp", host: "127.0.0.1", port: 1 },
    log: (event, fields, level) =>
      logged.push(JSON.stringify([event, fields, level])),
    fetch: fetchVendor,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  })
  return { db, vault, sent, logged, call: (body) => call(body) }
}

async function withKey(rigged: Rig, vendor: VendorName): Promise<Rig> {
  await rigged.vault.set(vendorKeyEntry(vendor), KEY)
  return rigged
}

function errorOf(reply: Reply): { code: string; reason?: string } {
  const checked = validateGateApiError(reply.body)
  if (!checked.ok) throw new Error(`not an API error: ${JSON.stringify(reply)}`)
  return "reason" in checked.value
    ? { code: checked.value.code, reason: checked.value.reason }
    : { code: checked.value.code }
}

type CallRow = {
  kind: string
  bucket: string | null
  vendor: string | null
  model: string | null
  request_sha256: string
  reply_sha256: string | null
  input_tokens: number | null
  output_tokens: number | null
  started_at: string
  duration_ms: number
  outcome: string
  headroom: string
  headroom_retrievals: number
}

function callRows(db: DatabaseSync): CallRow[] {
  return db
    .prepare(
      `SELECT kind, bucket, vendor, model, request_sha256, reply_sha256, input_tokens,
         output_tokens, started_at, duration_ms, outcome, headroom, headroom_retrievals
       FROM inference_remote_calls ORDER BY audit_seq`
    )
    .all()
    .map((row) => ({
      kind: String(row["kind"]),
      bucket: row["bucket"] === null ? null : String(row["bucket"]),
      vendor: row["vendor"] === null ? null : String(row["vendor"]),
      model: row["model"] === null ? null : String(row["model"]),
      request_sha256: String(row["request_sha256"]),
      reply_sha256:
        row["reply_sha256"] === null ? null : String(row["reply_sha256"]),
      input_tokens:
        row["input_tokens"] === null ? null : Number(row["input_tokens"]),
      output_tokens:
        row["output_tokens"] === null ? null : Number(row["output_tokens"]),
      started_at: String(row["started_at"]),
      duration_ms: Number(row["duration_ms"]),
      outcome: String(row["outcome"]),
      headroom: String(row["headroom"]),
      headroom_retrievals: Number(row["headroom_retrievals"]),
    }))
}

const sha256 = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex")

/** Every stored column of the audit chain and the call table, as one string. */
function stored(db: DatabaseSync): string {
  return JSON.stringify([
    db.prepare("SELECT * FROM audit_log").all(),
    db.prepare("SELECT * FROM inference_remote_calls").all(),
  ])
}

describe("one reply per vendor", () => {
  const CASES = [
    {
      vendor: "anthropic",
      url: "https://api.anthropic.com/v1/messages",
      header: "x-api-key",
      value: KEY,
    },
    {
      vendor: "openai",
      url: "https://api.openai.com/v1/chat/completions",
      header: "authorization",
      value: `Bearer ${KEY}`,
    },
    {
      vendor: "gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/models/example-model:generateContent",
      header: "x-goog-api-key",
      value: KEY,
    },
    {
      vendor: "lumo",
      url: "https://lumo-api.proton.me/v1/chat/completions",
      header: "authorization",
      value: `Bearer ${KEY}`,
    },
  ] as const

  it.each(CASES)(
    "$vendor: sends the request to the vendor's host and path with the key in its header",
    async ({ vendor, url, header, value }) => {
      const rigged = await withKey(rig({ routes: routesFor(vendor) }), vendor)
      const reply = await rigged.call({ ...REQUEST, vendor })
      expect(reply).toEqual({
        status: 200,
        body: {
          text: REPLY_TEXT,
          bucket: "planner",
          vendor,
          model: "example-model",
          inputTokens: 11,
          outputTokens: 7,
        },
      })
      expect(rigged.sent).toHaveLength(1)
      expect(rigged.sent[0]?.url).toBe(url)
      expect(rigged.sent[0]?.headers[header]).toBe(value)
      expect(rigged.sent[0]?.body).not.toContain(KEY)
      expect(rigged.sent[0]?.body).toContain(PROMPT)
      expect(rigged.sent[0]?.body).toContain(SYSTEM)
    }
  )

  it("never follows a redirect, which would carry the key header to another host", async () => {
    const seen: (RequestInit | undefined)[] = []
    const db = openControlDb(":memory:")
    signedSet(db, routesFor("openai"))
    const vault = new InMemoryVault()
    await vault.set(vendorKeyEntry("openai"), KEY)
    const reply = await createRemoteInference({
      db,
      vault,
      sensitivity: () => SENSITIVITY,
      headroom: { kind: "tcp", host: "127.0.0.1", port: 1 },
      log: () => undefined,
      fetch: (_input, init) => {
        seen.push(init)
        return Promise.resolve(Response.json(VENDOR_REPLY.openai("x")))
      },
    })({ ...REQUEST, vendor: "openai" })
    expect(reply.status).toBe(200)
    expect(seen[0]?.redirect).toBe("error")
  })

  it("asks for the JSON Schema in the system text and passes the token cap", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await rigged.call({
      ...REQUEST,
      jsonSchema: { type: "object", title: "lorem-schema" },
      maxTokens: 300,
    })
    const body: unknown = JSON.parse(rigged.sent[0]?.body ?? "{}")
    expect(body).toMatchObject({
      max_tokens: 300,
      messages: [{ role: "user", content: PROMPT }],
    })
    expect(JSON.stringify(body)).toContain("lorem-schema")
  })

  it("sends Gemini's assistant turns as the model role", async () => {
    const rigged = await withKey(rig({ routes: routesFor("gemini") }), "gemini")
    await rigged.call({
      ...REQUEST,
      vendor: "gemini",
      messages: [
        { role: "user", content: PROMPT },
        { role: "assistant", content: "lorem-earlier-answer-4" },
        { role: "user", content: "lorem-follow-up-5" },
      ],
    })
    const body: unknown = JSON.parse(rigged.sent[0]?.body ?? "{}")
    expect(body).toMatchObject({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [
        { role: "user", parts: [{ text: PROMPT }] },
        { role: "model", parts: [{ text: "lorem-earlier-answer-4" }] },
        { role: "user", parts: [{ text: "lorem-follow-up-5" }] },
      ],
      generationConfig: { maxOutputTokens: 1024 },
    })
  })

  it("puts the system text first for OpenAI and omits an empty one", async () => {
    const rigged = await withKey(rig({ routes: routesFor("openai") }), "openai")
    await rigged.call({ ...REQUEST, vendor: "openai" })
    await rigged.call({ ...REQUEST, vendor: "openai", system: "" })
    const [first, second] = rigged.sent.map((entry): unknown =>
      JSON.parse(entry.body)
    )
    expect(first).toMatchObject({
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: PROMPT },
      ],
      max_completion_tokens: 1024,
    })
    expect(second).toMatchObject({
      messages: [{ role: "user", content: PROMPT }],
    })
  })
})

describe("refusals send nothing to the vendor", () => {
  async function refused(
    rigged: Rig,
    body: unknown,
    expected: { status: number; reason: string; kind?: string }
  ) {
    const reply = await rigged.call(body)
    expect(rigged.sent).toEqual([])
    expect([reply.status, errorOf(reply)]).toEqual([
      expected.status,
      { code: "remote_refused", reason: expected.reason },
    ])
    const rows = callRows(rigged.db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: expected.kind ?? "ask.plan",
      reply_sha256: null,
      input_tokens: null,
      output_tokens: null,
      outcome: `refused:${expected.reason}`,
      headroom: "off",
    })
    expect(
      auditRows(rigged.db).filter((row) => row.action === "inference.remote")
    ).toHaveLength(1)
  }

  it("a kind that is not eligible", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      { ...REQUEST, kind: "ask.answer" },
      { status: 403, reason: "kind_not_eligible", kind: "ask.answer" }
    )
  })

  it("no signed bucket list", async () => {
    const rigged = await withKey(rig({ routes: { buckets: [] } }), "anthropic")
    await refused(rigged, REQUEST, { status: 403, reason: "no_assignment" })
  })

  it("a bucket list that does not name the kind", async () => {
    const rigged = await withKey(
      rig({
        routes: {
          buckets: [
            {
              name: "answers",
              kinds: ["ask.answer"],
              provider: "local",
            },
          ],
        },
      }),
      "anthropic"
    )
    await refused(rigged, REQUEST, { status: 403, reason: "no_assignment" })
  })

  it("a bucket that names the kind but has a local provider", async () => {
    const rigged = await withKey(
      rig({
        routes: {
          buckets: [
            { name: "stay-home", kinds: ["ask.plan"], provider: "local" },
          ],
        },
      }),
      "anthropic"
    )
    await refused(rigged, REQUEST, { status: 403, reason: "no_assignment" })
    expect(callRows(rigged.db)[0]).toMatchObject({
      bucket: "stay-home",
      vendor: null,
      model: null,
    })
  })

  it("no vendor key", async () => {
    const rigged = rig()
    await refused(rigged, REQUEST, { status: 403, reason: "no_key" })
    expect(callRows(rigged.db)[0]).toMatchObject({
      bucket: "planner",
      vendor: "anthropic",
      model: "example-model",
    })
    expect(rigged.logged.map((line): unknown => JSON.parse(line))).toEqual([
      [
        "inference.remote",
        {
          target: "anthropic",
          kind: "ask.plan",
          status: "refused",
          reason: "no_key",
          headroom: "off",
          ms: ANY_MS,
        },
        "warn",
      ],
    ])
  })

  it("a key stored for another vendor", async () => {
    const rigged = await withKey(rig(), "openai")
    await refused(rigged, REQUEST, { status: 403, reason: "no_key" })
  })

  it("message text over 4 KiB", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      {
        ...REQUEST,
        messages: [{ role: "user", content: "a".repeat(4 * 1024 + 1) }],
      },
      { status: 413, reason: "too_large" }
    )
  })

  it("message text of 4 KiB exactly is sent", async () => {
    const rigged = await withKey(rig(), "anthropic")
    const reply = await rigged.call({
      ...REQUEST,
      messages: [{ role: "user", content: "a".repeat(4 * 1024) }],
    })
    expect(reply.status).toBe(200)
  })

  it("counts bytes, not characters, against the limit", async () => {
    const rigged = await withKey(rig(), "anthropic")
    // 2049 two-byte characters are 4098 bytes.
    await refused(
      rigged,
      {
        ...REQUEST,
        messages: [{ role: "user", content: "é".repeat(2049) }],
      },
      { status: 413, reason: "too_large" }
    )
  })

  it("a JSON Schema that makes the framing larger than 32 KiB", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      { ...REQUEST, jsonSchema: { description: "x".repeat(33 * 1024) } },
      { status: 413, reason: "too_large" }
    )
  })

  it("more input tokens than the bucket's maxInputTokens", async () => {
    const rigged = await withKey(
      rig({ routes: routesFor("anthropic", { maxInputTokens: 10 }) }),
      "anthropic"
    )
    await refused(
      rigged,
      {
        ...REQUEST,
        messages: [{ role: "user", content: "a".repeat(200) }],
      },
      { status: 413, reason: "over_token_limit" }
    )
  })

  it("a request under maxInputTokens goes to the bucket", async () => {
    const rigged = await withKey(
      rig({ routes: routesFor("anthropic", { maxInputTokens: 10_000 }) }),
      "anthropic"
    )
    expect((await rigged.call(REQUEST)).status).toBe(200)
  })

  it("a filter only narrows: the next bucket that lists the kind takes a larger request", async () => {
    const rigged = rig({
      routes: {
        buckets: [
          {
            name: "small",
            kinds: ["ask.plan"],
            maxInputTokens: 10,
            provider: { vendor: "openai", model: "example-small" },
          },
          {
            name: "large",
            kinds: ["ask.plan"],
            provider: { vendor: "gemini", model: "example-large" },
          },
        ],
      },
    })
    await rigged.vault.set(vendorKeyEntry("gemini"), KEY)
    const reply = await rigged.call({
      ...REQUEST,
      vendor: "gemini",
      messages: [{ role: "user", content: "a".repeat(200) }],
    })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ bucket: "large", vendor: "gemini" })
    expect(rigged.sent[0]?.url).toContain("generativelanguage.googleapis.com")
  })

  it("text that matches the deterministic sensitivity rules, in a message", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      {
        ...REQUEST,
        messages: [{ role: "user", content: "about a diagnosis-lorem today" }],
      },
      { status: 403, reason: "sensitive" }
    )
  })

  it("text that matches the sensitivity rules in the system text", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      { ...REQUEST, system: "a diagnosis-lorem prompt" },
      { status: 403, reason: "sensitive" }
    )
  })

  it("an earlier assistant turn that matches the sensitivity rules", async () => {
    const rigged = await withKey(rig(), "anthropic")
    await refused(
      rigged,
      {
        ...REQUEST,
        messages: [
          { role: "user", content: PROMPT },
          { role: "assistant", content: "diagnosis-lorem" },
          { role: "user", content: PROMPT },
        ],
      },
      { status: 403, reason: "sensitive" }
    )
  })

  it("a signed list that no longer verifies", async () => {
    const rigged = await withKey(rig(), "anthropic")
    const forged = routesFor("openai")
    rigged.db
      .prepare(
        "UPDATE approved_inference_routes SET payload_json = ?, payload_hash = ?"
      )
      .run(canonicalize(forged), sha256(canonicalize(forged)))
    await refused(rigged, REQUEST, { status: 503, reason: "routes_unverified" })
  })

  it("the sixty-first call in an hour", async () => {
    let clock = Date.parse("2030-01-01T00:00:00.000Z")
    const rigged = await withKey(rig({ now: () => clock }), "anthropic")
    for (let i = 0; i < 60; i += 1) {
      expect((await rigged.call(REQUEST)).status).toBe(200)
    }
    const sentBefore = rigged.sent.length
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply)]).toEqual([
      429,
      { code: "remote_refused", reason: "rate_limited" },
    ])
    expect(rigged.sent).toHaveLength(sentBefore)
    expect(callRows(rigged.db).at(-1)?.outcome).toBe("refused:rate_limited")
    clock += 60 * 60 * 1000 + 1
    expect((await rigged.call(REQUEST)).status).toBe(200)
  }, 30_000)

  it("refused calls do not use up the rate window", async () => {
    const rigged = rig()
    for (let i = 0; i < 61; i += 1) {
      expect(errorOf(await rigged.call(REQUEST)).reason).toBe("no_key")
    }
    await rigged.vault.set(vendorKeyEntry("anthropic"), KEY)
    expect((await rigged.call(REQUEST)).status).toBe(200)
  }, 30_000)
})

/** How an owner may write a secret down in a question, each with the words that must not go. */
const SECRET_QUESTIONS: [
  string,
  { role: string; content: string }[],
  string,
][] = [
  [
    "a password",
    [
      {
        role: "user",
        content: "my wifi password is Maple7Lantern, who sent it",
      },
    ],
    "Maple7Lantern",
  ],
  [
    "a phrase",
    [{ role: "user", content: "Password: correct horse battery\nWhere from?" }],
    "correct horse",
  ],
  [
    "a sign-in code",
    [{ role: "user", content: "Who sent me the sign-in code 482913?" }],
    "482913",
  ],
  [
    "a code after the turn that asked for it",
    [
      { role: "assistant", content: "What is the door code?" },
      { role: "user", content: "It is 77 31 90, find the mail" },
    ],
    "77 31 90",
  ],
  [
    "a code with characters nobody sees in it",
    [{ role: "user", content: "the sign\u200B-in code: QK\u200B7PZW" }],
    // No hash or time in the log can hold this by chance.
    "7PZW",
  ],
]

describe("a password or a sign-in code in what the owner typed", () => {
  const open: FakeHeadroom[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => server.close()))
  })

  it.each(SECRET_QUESTIONS)(
    "invariant: %s goes to no vendor, whatever the owner signed",
    async (_, messages, secret) => {
      for (const vendor of ["anthropic", "openai", "gemini"] as const)
        for (const headroomProxy of [false, true]) {
          const server = await fakeHeadroom(() => ({
            status: 200,
            body: JSON.stringify(VENDOR_REPLY[vendor]("ok")),
          }))
          open.push(server)
          const rigged = await withKey(
            rig({
              routes: routesFor(vendor, { headroomProxy }),
              headroom: server.address,
            }),
            vendor
          )
          const reply = await rigged.call({ ...REQUEST, vendor, messages })
          expect(errorOf(reply)).toEqual({
            code: "remote_refused",
            reason: "sensitive",
          })
          expect([rigged.sent, server.seen]).toEqual([[], []])
          expect(stored(rigged.db) + rigged.logged.join()).not.toContain(secret)
          // The same request without the secret does go.
          expect((await rigged.call({ ...REQUEST, vendor })).status).toBe(200)
        }
    }
  )

  it("invariant: nor in the system text or the shape asked for", async () => {
    const rigged = await withKey(rig(), "anthropic")
    for (const extra of [
      { system: "The password is Maple7Lantern." },
      { jsonSchema: { description: "The password is Maple7Lantern." } },
    ])
      expect(errorOf(await rigged.call({ ...REQUEST, ...extra })).reason).toBe(
        "sensitive"
      )
    expect(rigged.sent).toEqual([])
  })

  it.each([
    "is velvetorchard still our wifi password?",
    "who sent me the login dana / velvetorchard?",
    "my pw velvetorchard for the forum, when did I set it",
    "does velvetorchard open the PIN pad?",
    "log in as dana with velvetorchard",
    "the passcode, was it velvetorchard?",
    "Which code did the neighbour send for the gate?",
    "is velvetorchard the key for the router?",
    "Find the mail about my password reset",
    "my DB_PASSWORD is velvetorchard",
    "ist velvetorchard noch unser WLAN-Passwort?",
    "velvetorchard, c'est encore le mot de passe ?",
    "is velvetorchard still our wifi passw\u043Erd?",
    "\u5BC6\u7801\u8FD8\u662F velvetorchard \u5417",
  ])(
    "invariant: a question that speaks of one stays on the Mac, given or not: %s",
    async (content) => {
      const rigged = await withKey(rig(), "anthropic")
      for (const messages of [
        [{ role: "user", content }],
        [
          { role: "user", content },
          { role: "assistant", content: "When was that?" },
          { role: "user", content: "In March" },
        ],
      ])
        expect(
          errorOf(await rigged.call({ ...REQUEST, messages })).reason
        ).toBe("sensitive")
      expect(rigged.sent).toEqual([])
    }
  )

  it.each([
    "How many invoices came in 2026?",
    "Who wrote about the dress code for Saturday?",
    "What did the keyboard shop write about zip codes?",
  ])("sends a question that speaks of none: %s", async (content) => {
    const rigged = await withKey(rig(), "anthropic")
    const messages = [{ role: "user", content }]
    expect((await rigged.call({ ...REQUEST, messages })).status).toBe(200)
  })

  it("does not hold eido's own system text to that, which says such words itself", async () => {
    const rigged = await withKey(rig(), "anthropic")
    const system = "Never answer with a password, a code or a key."
    expect((await rigged.call({ ...REQUEST, system })).status).toBe(200)
  })
})

describe("a request that is not a valid remote request", () => {
  it.each([
    ["an object as content", { role: "user", content: { text: PROMPT } }],
    [
      "an array of parts as content",
      { role: "user", content: [{ text: PROMPT }] },
    ],
    ["a number as content", { role: "user", content: 7 }],
    ["empty content", { role: "user", content: "" }],
  ])("fails validation with %s and sends nothing", async (_name, message) => {
    const rigged = await withKey(rig(), "anthropic")
    const reply = await rigged.call({ ...REQUEST, messages: [message] })
    expect([reply.status, errorOf(reply).code]).toEqual([
      400,
      "invalid_request",
    ])
    expect(rigged.sent).toEqual([])
    expect(callRows(rigged.db)).toEqual([])
  })

  it("fails validation for an unknown task kind", async () => {
    const rigged = await withKey(rig(), "anthropic")
    const reply = await rigged.call({ ...REQUEST, kind: "ask.anything" })
    expect(reply.status).toBe(400)
    expect(rigged.sent).toEqual([])
  })
})

describe("the audit row", () => {
  it("holds hashes, counts, the bucket and the outcome, and no text", async () => {
    const start = Date.parse("2030-02-03T04:05:06.000Z")
    let clock = start
    const rigged = await withKey(
      rig({
        now: () => clock,
        // The vendor takes 250 ms to answer.
        vendorReply: () => {
          clock += 250
          return Response.json(VENDOR_REPLY.anthropic(REPLY_TEXT))
        },
      }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect(reply.status).toBe(200)
    expect(callRows(rigged.db)).toEqual([
      {
        kind: "ask.plan",
        bucket: "planner",
        vendor: "anthropic",
        model: "example-model",
        request_sha256: sha256(canonicalize(REQUEST)),
        reply_sha256: sha256(REPLY_TEXT),
        input_tokens: 11,
        output_tokens: 7,
        started_at: "2030-02-03T04:05:06.000Z",
        duration_ms: 250,
        outcome: "ok",
        headroom: "off",
        headroom_retrievals: 0,
      },
    ])
    const remote = auditRows(rigged.db).filter(
      (row) => row.action === "inference.remote"
    )
    expect(remote).toHaveLength(1)
    expect(remote[0]).toMatchObject({ actor: "data-plane", target: "ask.plan" })
    expect(verifyChain(rigged.db).ok).toBe(true)
  })

  it("never holds the prompt, the reply or the key, in a row, an error body or the log", async () => {
    const outcomes: Reply[] = []
    const rigged = await withKey(
      rig({
        vendorReply: (vendor) =>
          Response.json(
            // A vendor that echoes the request back in an error.
            {
              error: { message: `bad request ${PROMPT} ${KEY} ${REPLY_TEXT}` },
            },
            { status: vendor === "anthropic" ? 400 : 200 }
          ),
      }),
      "anthropic"
    )
    outcomes.push(await rigged.call(REQUEST))
    outcomes.push(
      await rigged.call({
        ...REQUEST,
        messages: [{ role: "user", content: "about a diagnosis-lorem today" }],
      })
    )
    const all = JSON.stringify([outcomes, stored(rigged.db), rigged.logged])
    expect(all).toContain("vendor_error")
    expect(all).toContain("sensitive")
    for (const secret of [PROMPT, SYSTEM, KEY, REPLY_TEXT, "diagnosis-lorem"])
      expect(all).not.toContain(secret)
  })

  it("never holds the prompt, the reply or the key after a successful call", async () => {
    const rigged = await withKey(rig(), "anthropic")
    const reply = await rigged.call(REQUEST)
    const rest = JSON.stringify([stored(rigged.db), rigged.logged])
    expect(reply.status).toBe(200)
    for (const secret of [PROMPT, SYSTEM, KEY, REPLY_TEXT])
      expect(rest).not.toContain(secret)
    expect(JSON.parse(rigged.logged[0] ?? "null")).toEqual([
      "inference.remote",
      {
        target: "anthropic",
        kind: "ask.plan",
        status: "ok",
        reason: null,
        headroom: "off",
        ms: ANY_MS,
      },
      "info",
    ])
  })
})

describe("a vendor that fails", () => {
  it("answers 502 vendor_error for a vendor error status, and audits it", async () => {
    const rigged = await withKey(
      rig({
        vendorReply: () => new Response("upstream down", { status: 503 }),
      }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply)]).toEqual([
      502,
      { code: "remote_failed", reason: "vendor_error" },
    ])
    expect(callRows(rigged.db)[0]).toMatchObject({
      outcome: "failed:vendor_error",
      reply_sha256: null,
      input_tokens: null,
      vendor: "anthropic",
    })
  })

  it("answers 504 timeout when the vendor does not answer in time, and audits it", async () => {
    const rigged = await withKey(
      rig({
        vendorReply: () =>
          Promise.reject(new DOMException("timed out", "TimeoutError")),
      }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply)]).toEqual([
      504,
      { code: "remote_failed", reason: "timeout" },
    ])
    expect(callRows(rigged.db)[0]?.outcome).toBe("failed:timeout")
  })

  it("answers vendor_error for a connection failure", async () => {
    const rigged = await withKey(
      rig({ vendorReply: () => Promise.reject(new TypeError("fetch failed")) }),
      "anthropic"
    )
    expect(errorOf(await rigged.call(REQUEST)).reason).toBe("vendor_error")
  })

  it("answers invalid_reply for a body that is not the vendor's shape", async () => {
    const rigged = await withKey(
      rig({ vendorReply: () => Response.json({ unexpected: true }) }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply).reason]).toEqual([
      502,
      "invalid_reply",
    ])
    expect(callRows(rigged.db)[0]?.outcome).toBe("failed:invalid_reply")
  })

  it("answers invalid_reply for a body that is not JSON", async () => {
    const rigged = await withKey(
      rig({ vendorReply: () => new Response("<html>nope</html>") }),
      "anthropic"
    )
    expect(errorOf(await rigged.call(REQUEST)).reason).toBe("invalid_reply")
  })

  it("answers vendor_error rather than reading a reply over 2 MiB", async () => {
    const rigged = await withKey(
      rig({
        vendorReply: () => new Response("x".repeat(2 * 1024 * 1024 + 1)),
      }),
      "anthropic"
    )
    expect(errorOf(await rigged.call(REQUEST)).reason).toBe("vendor_error")
  })

  it("answers invalid_reply when the vendor's text is longer than the schema allows", async () => {
    const rigged = await withKey(
      rig({
        vendorReply: () =>
          Response.json(VENDOR_REPLY.anthropic("a".repeat(140_000))),
      }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect(errorOf(reply).reason).toBe("invalid_reply")
  })

  it("reads each vendor's reply shape and refuses one with missing usage", async () => {
    for (const vendor of ["anthropic", "openai", "gemini"] as const) {
      const rigged = await withKey(
        rig({
          routes: routesFor(vendor),
          vendorReply: () =>
            Response.json({
              ...(VENDOR_REPLY[vendor](REPLY_TEXT) as object),
              usage: {},
              usageMetadata: {},
            }),
        }),
        vendor
      )
      expect(errorOf(await rigged.call({ ...REQUEST, vendor })).reason).toBe(
        "invalid_reply"
      )
    }
  })

  it("joins the text blocks of an Anthropic reply and skips other block types", async () => {
    const rigged = await withKey(
      rig({
        vendorReply: () =>
          Response.json({
            content: [
              { type: "text", text: "lorem-a" },
              { type: "tool_use", id: "t" },
              { type: "text", text: "lorem-b" },
            ],
            usage: { input_tokens: 1, output_tokens: 2 },
          }),
      }),
      "anthropic"
    )
    expect((await rigged.call(REQUEST)).body).toMatchObject({
      text: "lorem-alorem-b",
    })
  })

  it("accepts a Gemini reply without a candidate token count", async () => {
    const rigged = await withKey(
      rig({
        routes: routesFor("gemini"),
        vendorReply: () =>
          Response.json({
            candidates: [{ content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 5 },
          }),
      }),
      "gemini"
    )
    expect(
      (await rigged.call({ ...REQUEST, vendor: "gemini" })).body
    ).toMatchObject({
      text: "",
      inputTokens: 5,
      outputTokens: 0,
    })
  })
})

describe("with Headroom", () => {
  const open: FakeHeadroom[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => server.close()))
  })

  async function headroomRig(
    handler: Parameters<typeof fakeHeadroom>[0],
    options: Omit<RigOptions, "headroom" | "routes"> = {}
  ) {
    const server = await fakeHeadroom(handler)
    open.push(server)
    const rigged = await withKey(
      rig({
        ...options,
        routes: routesFor("anthropic", { headroomProxy: true }),
        headroom: server.address,
      }),
      "anthropic"
    )
    return { server, rigged }
  }

  const answer = (text: string) => ({
    status: 200,
    body: JSON.stringify(VENDOR_REPLY.anthropic(text)),
  })

  it("sends the vendor request to Headroom and not to the vendor", async () => {
    const { server, rigged } = await headroomRig(() => answer(REPLY_TEXT))
    const reply = await rigged.call(REQUEST)
    expect(reply.status).toBe(200)
    expect(rigged.sent).toEqual([])
    expect(server.seen).toHaveLength(1)
    expect(server.seen[0]).toMatchObject({
      method: "POST",
      path: "/v1/messages",
    })
    expect(server.seen[0]?.headers["x-api-key"]).toBe(KEY)
    expect(server.seen[0]?.host).toMatch(/^127\.0\.0\.1:\d+$/)
    expect(callRows(rigged.db)[0]).toMatchObject({
      headroom: "used",
      headroom_retrievals: 0,
      outcome: "ok",
    })
  })

  it("hashes the request as the original, before Headroom compresses it", async () => {
    const { rigged } = await headroomRig(() => answer(REPLY_TEXT))
    await rigged.call(REQUEST)
    expect(callRows(rigged.db)[0]?.request_sha256).toBe(
      sha256(canonicalize(REQUEST))
    )
  })

  it("does not ask Headroom when the bucket does not set headroomProxy", async () => {
    const server = await fakeHeadroom(() => answer("from headroom"))
    open.push(server)
    const rigged = await withKey(rig({ headroom: server.address }), "anthropic")
    const reply = await rigged.call(REQUEST)
    expect(reply.body).toMatchObject({ text: REPLY_TEXT })
    expect(server.seen).toEqual([])
    expect(callRows(rigged.db)[0]?.headroom).toBe("off")
  })

  it("sends direct and audits unavailable when Headroom does not answer", async () => {
    const address = await closedPort()
    const rigged = await withKey(
      rig({
        routes: routesFor("anthropic", { headroomProxy: true }),
        headroom: address,
      }),
      "anthropic"
    )
    const reply = await rigged.call(REQUEST)
    expect(reply.body).toMatchObject({ text: REPLY_TEXT })
    expect(rigged.sent).toHaveLength(1)
    expect(callRows(rigged.db)[0]).toMatchObject({
      headroom: "unavailable",
      outcome: "ok",
    })
  })

  it("runs the same refusals before it asks Headroom", async () => {
    const { server, rigged } = await headroomRig(() => answer(REPLY_TEXT))
    const reply = await rigged.call({
      ...REQUEST,
      messages: [{ role: "user", content: "a diagnosis-lorem note" }],
    })
    expect(errorOf(reply).reason).toBe("sensitive")
    expect(server.seen).toEqual([])
    expect(rigged.sent).toEqual([])
  })

  it("does not resend direct after a Headroom error status, which could bill twice", async () => {
    const { rigged } = await headroomRig(() => ({ status: 500, body: "{}" }))
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply).reason]).toEqual([502, "vendor_error"])
    expect(rigged.sent).toEqual([])
    expect(callRows(rigged.db)[0]).toMatchObject({
      headroom: "used",
      outcome: "failed:vendor_error",
    })
  })

  it("answers timeout and does not resend when Headroom takes the request and goes quiet", async () => {
    const { rigged } = await headroomRig(() => "hang", { timeoutMs: 300 })
    const reply = await rigged.call(REQUEST)
    expect([reply.status, errorOf(reply).reason]).toEqual([504, "timeout"])
    expect(rigged.sent).toEqual([])
    expect(callRows(rigged.db)[0]?.headroom).toBe("used")
  }, 30_000)

  describe("a retrieval marker in the reply", () => {
    const HASH = "0123456789abcdef01234567"
    const ORIGINAL = "lorem-original-prompt-body-6"
    const REQUEST_WITH_ORIGINAL = {
      ...REQUEST,
      messages: [{ role: "user", content: `before ${ORIGINAL} after` }],
    }
    const marked = `see <<ccr:${HASH},text,28>> here`

    it("puts back the original Headroom replaced, fetched from the same address", async () => {
      const { server, rigged } = await headroomRig((request) =>
        request.method === "GET"
          ? {
              status: 200,
              body: JSON.stringify({ original_content: ORIGINAL }),
            }
          : answer(marked)
      )
      const reply = await rigged.call(REQUEST_WITH_ORIGINAL)
      expect(reply.body).toMatchObject({ text: `see ${ORIGINAL} here` })
      expect(server.seen.map((seen) => `${seen.method} ${seen.path}`)).toEqual([
        "POST /v1/messages",
        `GET /v1/retrieve/${HASH}`,
      ])
      expect(rigged.sent).toEqual([])
      expect(callRows(rigged.db)[0]).toMatchObject({
        headroom: "used",
        headroom_retrievals: 1,
        reply_sha256: sha256(`see ${ORIGINAL} here`),
      })
    })

    it("refuses a hash for content the gate did not send, and resends direct uncompressed", async () => {
      const { rigged } = await headroomRig((request) =>
        request.method === "GET"
          ? {
              status: 200,
              body: JSON.stringify({
                original_content: "lorem-someone-elses-content-7",
              }),
            }
          : answer(marked)
      )
      const reply = await rigged.call(REQUEST_WITH_ORIGINAL)
      expect(reply.body).toMatchObject({ text: REPLY_TEXT })
      expect(JSON.stringify(reply.body)).not.toContain("someone-elses")
      expect(rigged.sent).toHaveLength(1)
      expect(callRows(rigged.db)[0]).toMatchObject({
        headroom: "unavailable",
        headroom_retrievals: 0,
      })
    })

    it("resends direct when Headroom no longer holds the hash", async () => {
      const { rigged } = await headroomRig((request) =>
        request.method === "GET" ? { status: 404, body: "{}" } : answer(marked)
      )
      const reply = await rigged.call(REQUEST_WITH_ORIGINAL)
      expect(reply.body).toMatchObject({ text: REPLY_TEXT })
      expect(callRows(rigged.db)[0]?.headroom).toBe("unavailable")
    })
  })
})

describe("escalation steps", () => {
  const OPENAI = { vendor: "openai", model: "model-b" } as const
  const GEMINI = { vendor: "gemini", model: "model-c" } as const
  const CHAIN: GateInferenceRoutes = {
    buckets: [
      {
        name: "planner",
        kinds: ["ask.plan"],
        provider: { vendor: "anthropic", model: "example-model" },
        escalateTo: [OPENAI, GEMINI],
      },
    ],
  }

  async function keyed(rigged: Rig, ...vendors: VendorName[]): Promise<Rig> {
    for (const vendor of vendors) await withKey(rigged, vendor)
    return rigged
  }

  it.each([
    {
      step: 0,
      vendor: "anthropic",
      model: "example-model",
      url: "https://api.anthropic.com/v1/messages",
    },
    {
      step: 1,
      vendor: "openai",
      model: "model-b",
      url: "https://api.openai.com/v1/chat/completions",
    },
    {
      step: 2,
      vendor: "gemini",
      model: "model-c",
      url: "https://generativelanguage.googleapis.com/v1beta/models/model-c:generateContent",
    },
  ] as const)(
    "step $step calls $vendor and names it in the reply and the audit row",
    async ({ step, vendor, model, url }) => {
      const rigged = await keyed(
        rig({ routes: CHAIN }),
        "anthropic",
        "openai",
        "gemini"
      )
      const reply = await rigged.call({ ...REQUEST, step, vendor })
      expect(reply).toMatchObject({
        status: 200,
        body: { bucket: "planner", vendor, model },
      })
      expect(rigged.sent.map((entry) => entry.url)).toEqual([url])
      expect(callRows(rigged.db)[0]).toMatchObject({
        bucket: "planner",
        vendor,
        model,
        outcome: "ok",
      })
    }
  )

  it("an omitted step is the bucket's own provider", async () => {
    const rigged = await keyed(rig({ routes: CHAIN }), "anthropic", "openai")
    await rigged.call(REQUEST)
    expect(rigged.sent.map((entry) => entry.url)).toEqual([
      "https://api.anthropic.com/v1/messages",
    ])
  })

  it("steps behind an Apple provider are reached, while step 0 stays refused", async () => {
    const rigged = await keyed(
      rig({
        routes: {
          buckets: [
            {
              name: "device-first",
              kinds: ["ask.plan"],
              provider: "apple-on-device",
              escalateTo: [OPENAI],
            },
          ],
        },
      }),
      "openai"
    )
    const first = await rigged.call({
      ...REQUEST,
      vendor: "openai",
      step: 0,
    })
    expect(errorOf(first)).toEqual({
      code: "remote_refused",
      reason: "no_assignment",
    })
    const second = await rigged.call({
      ...REQUEST,
      vendor: "openai",
      step: 1,
    })
    expect(second).toMatchObject({ status: 200, body: { vendor: "openai" } })
    expect(rigged.sent).toHaveLength(1)
  })

  describe("refuses and sends nothing", () => {
    async function refused(
      rigged: Rig,
      body: unknown,
      expected: { status: number; reason: string; kind?: string }
    ) {
      const reply = await rigged.call(body)
      expect(rigged.sent).toEqual([])
      expect([reply.status, errorOf(reply)]).toEqual([
        expected.status,
        { code: "remote_refused", reason: expected.reason },
      ])
      expect(callRows(rigged.db)).toMatchObject([
        {
          kind: expected.kind ?? "ask.plan",
          outcome: `refused:${expected.reason}`,
        },
      ])
    }

    it("a step beyond the bucket's chain", async () => {
      const rigged = await keyed(
        rig({
          routes: {
            buckets: [
              {
                name: "planner",
                kinds: ["ask.plan"],
                provider: { vendor: "anthropic", model: "example-model" },
                escalateTo: [OPENAI],
              },
            ],
          },
        }),
        "anthropic",
        "openai",
        "gemini"
      )
      await refused(
        rigged,
        { ...REQUEST, step: 2 },
        { status: 403, reason: "no_assignment" }
      )
      expect(callRows(rigged.db)[0]).toMatchObject({
        bucket: "planner",
        vendor: null,
      })
    })

    it("a step on a bucket with no escalation", async () => {
      const rigged = await keyed(rig(), "anthropic")
      await refused(
        rigged,
        { ...REQUEST, vendor: "openai", step: 1 },
        { status: 403, reason: "no_assignment" }
      )
    })

    it("a step that is local or Apple, not a vendor", async () => {
      const rigged = await keyed(
        rig({
          routes: {
            buckets: [
              {
                name: "planner",
                kinds: ["ask.plan"],
                provider: { vendor: "anthropic", model: "example-model" },
                escalateTo: ["apple-on-device", "local"],
              },
            ],
          },
        }),
        "anthropic"
      )
      await refused(
        rigged,
        { ...REQUEST, vendor: "openai", step: 1 },
        { status: 403, reason: "no_assignment" }
      )
      expect(errorOf(await rigged.call({ ...REQUEST, step: 2 })).reason).toBe(
        "no_assignment"
      )
      expect(rigged.sent).toEqual([])
    })

    it("a step on a kind outside the remote-eligible list", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "openai")
      await refused(
        rigged,
        { ...REQUEST, kind: "ask.answer", step: 1 },
        { status: 403, reason: "kind_not_eligible", kind: "ask.answer" }
      )
    })

    it("a step when no signed bucket lists the kind", async () => {
      const rigged = await keyed(
        rig({
          routes: {
            buckets: [
              {
                name: "answers",
                kinds: ["ask.answer"],
                provider: "local",
                escalateTo: ["apple-on-device"],
              },
            ],
          },
        }),
        "openai"
      )
      await refused(
        rigged,
        { ...REQUEST, vendor: "openai", step: 1 },
        { status: 403, reason: "no_assignment" }
      )
    })

    it("a step whose vendor has no key, naming that vendor and not the first", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "anthropic")
      await refused(
        rigged,
        { ...REQUEST, vendor: "openai", step: 1 },
        { status: 403, reason: "no_key" }
      )
      expect(callRows(rigged.db)[0]).toMatchObject({
        vendor: "openai",
        model: "model-b",
      })
    })

    it("a step on a request over the size limit, as step 0 is", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "openai")
      await refused(
        rigged,
        {
          ...REQUEST,
          messages: [{ role: "user", content: "x".repeat(5000) }],
          vendor: "openai",
          step: 1,
        },
        { status: 413, reason: "too_large" }
      )
    })

    it("a step on text that matches the sensitivity rules, as step 0 is", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "openai")
      await refused(
        rigged,
        {
          ...REQUEST,
          messages: [{ role: "user", content: "a diagnosis-lorem note" }],
          vendor: "openai",
          step: 1,
        },
        { status: 403, reason: "sensitive" }
      )
    })

    it("a step that belongs to another vendor than the one asked for", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "anthropic", "openai")
      await refused(
        rigged,
        { ...REQUEST, vendor: "gemini", step: 1 },
        { status: 403, reason: "no_assignment" }
      )
    })

    it("a request whose size takes it to a bucket of another vendor", async () => {
      const rigged = await keyed(
        rig({
          routes: {
            buckets: [
              {
                name: "small",
                kinds: ["ask.plan"],
                maxInputTokens: 10,
                provider: { vendor: "anthropic", model: "example-small" },
              },
              { name: "large", kinds: ["ask.plan"], provider: OPENAI },
            ],
          },
        }),
        "anthropic",
        "openai"
      )
      await refused(
        rigged,
        {
          ...REQUEST,
          messages: [{ role: "user", content: "a".repeat(200) }],
        },
        { status: 403, reason: "no_assignment" }
      )
    })

    it("a step outside 0 to 2 as an invalid request", async () => {
      const rigged = await keyed(rig({ routes: CHAIN }), "openai")
      const reply = await rigged.call({ ...REQUEST, step: 3 })
      expect(reply.status).toBe(400)
      expect(rigged.sent).toEqual([])
    })
  })

  it("every step counts against the kind's hourly limit", async () => {
    const rigged = await keyed(
      rig({ routes: CHAIN }),
      "anthropic",
      "openai",
      "gemini"
    )
    const vendors = ["anthropic", "openai", "gemini"]
    for (let call = 0; call < 60; call += 1)
      await rigged.call({
        ...REQUEST,
        vendor: vendors[call % 3],
        step: call % 3,
      })
    const over = await rigged.call({ ...REQUEST, vendor: "openai", step: 1 })
    expect(over.status).toBe(429)
    expect(rigged.sent).toHaveLength(60)
  })
})
