import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  validateGateCleanFound,
  validateGateCleanRestored,
  validateGateCleanShares,
  validateGateLoginOptions,
} from "@eido/schemas"
import type { GateRequest, Handler, Reply } from "../http"
import { PHONE_ROUTES, phoneHandler } from "../phone-routes"
import type { PhoneState } from "../phone-routes"
import {
  assertion,
  auditRows,
  setup,
  testAuthenticator,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault, KeychainLockedError } from "../vault/vault"
import { CLEAN_DB_FILE, MAX_SAVED, openCleanStore } from "./store"
import type { CleanStore } from "./store"

const HOST = "gate.example.invalid"
const START = new Date("2026-12-24T15:00:00.000Z")
const TEXT = "Dana Whitlock wants $1,850. The surgery is soon."

let s: Setup
let dir: string
let store: CleanStore
let state: PhoneState
let handler: Handler
let cookie: string

const call = (
  path: string,
  body?: unknown,
  options: { cookie?: string; raw?: string; oversize?: boolean } = {}
): Promise<Reply> => {
  const request: GateRequest = {
    method: body === undefined && options.raw === undefined ? "GET" : "POST",
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      contentType: "application/json",
      cookie: options.cookie ?? cookie,
    },
    body: () =>
      Promise.resolve(
        options.oversize === true
          ? { ok: false }
          : { ok: true, text: options.raw ?? JSON.stringify(body) }
      ),
  }
  return Promise.resolve(handler(request))
}

beforeEach(async () => {
  s = setup([])
  dir = mkdtempSync(join(tmpdir(), "eido-clean-"))
  store = openCleanStore({
    path: join(dir, CLEAN_DB_FILE),
    vault: new InMemoryVault(),
    now: () => START,
  })
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN, clean: store }
  handler = phoneHandler({
    gate: () => state,
    allowedHosts: [HOST],
    basePath: "",
    now: () => START,
  })
  const auth = testAuthenticator()
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
    )
    .run(auth.credentialId, auth.publicKey, START.toISOString())
  cookie = ""
  const options = validateGateLoginOptions(
    (await call("/auth/login/options", {})).body
  )
  if (!options.ok) throw new Error("no login options")
  const reply = await call("/auth/login", {
    assertion: assertion(auth, options.value.challenge),
  })
  cookie = [reply.headers?.["Set-Cookie"] ?? reply.headers?.["set-cookie"]]
    .flat()
    .map((one) => (one ?? "").split(";")[0])
    .join("; ")
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
  s.cleanup()
})

async function found(body: object) {
  const checked = validateGateCleanFound((await call("/clean/find", body)).body)
  if (!checked.ok) throw new Error(checked.errors.join())
  return checked.value
}
async function restored(body: object) {
  const checked = validateGateCleanRestored(
    (await call("/clean/restore", body)).body
  )
  if (!checked.ok) throw new Error(checked.errors.join())
  return checked.value
}
const cleanAudit = () =>
  auditRows(s.db)
    .filter((row) => String(row["action"]).startsWith("clean."))
    .map((row) => [row["actor"], row["action"], row["target"]])

describe("who reaches the cleaner", () => {
  const routes = PHONE_ROUTES.filter((route) => route.path.startsWith("/clean"))

  it.each(routes.map((route) => [route.path, route.method] as const))(
    "%s needs the owner's session",
    async (path, method) => {
      const reply = await call(path, method === "GET" ? undefined : {}, {
        cookie: "eido_gate_session=nobody",
      })
      expect(reply.status).toBe(401)
    }
  )

  it.each(routes.filter((r) => r.method === "POST").map((route) => route.path))(
    "%s refuses what is not a request of its own",
    async (path) => {
      expect((await call(path, { text: "", days: 2 })).status).toBe(400)
      expect((await call(path, undefined, { raw: "{" })).status).toBe(400)
      expect((await call(path, {}, { oversize: true })).status).toBe(413)
    }
  )
})

describe("cleaning a text and bringing the answer back", () => {
  it("finds, saves, lists, restores and deletes", async () => {
    const { letters, details } = await found({ text: TEXT })
    expect(details.map(({ n, type, value }) => [n, type, value])).toEqual([
      [1, "Person", "Dana Whitlock"],
      [2, "Amount", "$1,850"],
      [3, "Private sentence", "The surgery is soon"],
    ])
    const items = details.map(({ n, type, value }) => ({ n, type, value }))
    const saved = await call("/clean/save", { letters, days: 7, items })
    const list = {
      shares: [
        {
          letters,
          savedAt: START.toISOString(),
          expiresAt: "2026-12-31T15:00:00.000Z",
          count: 3,
          preview: ["Dana Whitlock", "$1,850"],
        },
      ],
    }
    expect(validateGateCleanShares(saved.body)).toEqual({
      ok: true,
      value: list,
    })
    expect((await call("/clean/saved")).body).toEqual(list)

    expect(
      await restored({ text: `Tell [Person ${letters}1] it is fine` })
    ).toMatchObject({
      pieces: [
        { kind: "text", text: "Tell " },
        { kind: "back", text: "Dana Whitlock" },
        { kind: "text", text: " it is fine" },
      ],
      found: [
        {
          letters,
          back: 1,
          savedAt: START.toISOString(),
          preview: ["Dana Whitlock", "$1,850"],
        },
      ],
      unused: ["$1,850", "The surgery is soon"],
    })

    expect((await call("/clean/delete", { letters })).body).toEqual({
      shares: [],
    })
    const late = await restored({ text: `[Person ${letters}1]` })
    expect(late.pieces).toMatchObject([{ kind: "left", why: "gone" }])
    expect(late.gone).toEqual([
      {
        letters,
        savedAt: START.toISOString(),
        deletedAt: START.toISOString(),
      },
    ])
    expect(cleanAudit()).toEqual([
      ["approver", "clean.saved", "clean"],
      ["approver", "clean.restored", "clean"],
      ["approver", "clean.deleted", "clean"],
    ])
  })

  it("hides what one of the owner's own patterns finds", async () => {
    const text = "We met at noon. Project heron slipped again."
    expect((await found({ text })).details).toEqual([])
    const { sensitivity } = state.policy
    const patterns = { ...sensitivity.patterns, heron: "project heron" }
    state = {
      ...state,
      policy: { ...state.policy, sensitivity: { ...sensitivity, patterns } },
    }
    expect((await found({ text })).details).toMatchObject([
      { kind: "sensitive", value: "Project heron slipped again" },
    ])
  })

  it("keeps the letters and numbers a text already has, with new names and words", async () => {
    const { details } = await found({
      text: "Pay northwind $20",
      letters: "WXV",
      names: [{ type: "Company", value: "Northwind" }],
      words: ["pay"],
      numbered: [{ n: 1, type: "Amount", value: "$20" }],
    })
    expect(details.map(({ n, value, at }) => [n, value, at])).toEqual([
      [2, "Pay", 0],
      [3, "northwind", 500],
      [1, "$20", 400],
    ])
  })

  it("restores from the text on the screen, saved in part or not at all", async () => {
    const open = {
      letters: "WXV",
      items: [{ n: 2, type: "Amount", value: "$20" }],
      shared: "[Person WXV1] owes [Amount WXV2]",
    }
    const before = await restored({ text: "[Amount WXV2], not $30", open })
    expect(before.found).toEqual([
      { letters: "WXV", back: 1, preview: ["$20"] },
    ])
    expect(before.pieces.at(-1)).toMatchObject({ raw: "$30", why: "figure" })
    await call("/clean/save", {
      letters: "WXV",
      days: 1,
      items: [{ n: 1, type: "Person", value: "Dana" }],
    })
    const after = await restored({ text: "[Person WXV1] [Amount WXV2]", open })
    expect(after.found).toMatchObject([{ letters: "WXV", back: 2 }])
  })

  it("holds back another saved text's details until the owner says so", async () => {
    for (const [letters, value] of [
      ["WXV", "Dana"],
      ["KBN", "Robin"],
    ])
      await call("/clean/save", {
        letters,
        days: 1,
        items: [{ n: 1, type: "Person", value }],
      })
    const text = "[Person WXV1], [Person WXV1] and [Person KBN1]"
    const first = await restored({ text })
    expect(first.others).toMatchObject([{ letters: "KBN", preview: ["Robin"] }])
    expect(JSON.stringify(first.pieces)).not.toContain("Robin")
    const both = await restored({ text, also: ["KBN"] })
    expect(both.pieces.at(-1)).toMatchObject({ kind: "back", text: "Robin" })
  })

  it("uses the text the owner picked", async () => {
    await call("/clean/save", {
      letters: "WXV",
      days: 1,
      items: [{ n: 1, type: "Person", value: "Dana" }],
    })
    expect((await restored({ text: "Hi [Person 1]" })).pick).toBe(true)
    const picked = await restored({ text: "Hi [Person 1]", picked: "WXV" })
    expect(picked.pieces.at(-1)).toMatchObject({ kind: "back", text: "Dana" })
  })
})

describe("when it can't", () => {
  const items = [{ n: 1, type: "Person", value: "Dana" }]

  it("says the letters are taken", async () => {
    await call("/clean/save", { letters: "WXV", days: 1, items })
    expect(
      await call("/clean/save", { letters: "WXT", days: 1, items })
    ).toMatchObject({ status: 409, body: { code: "clean_letters_taken" } })
  })

  it("says it is full", async () => {
    for (let i = 0; i < MAX_SAVED; i++)
      await store.save({
        letters: store.letters(""),
        days: 1,
        items: [{ n: 1, type: "Person", value: "Dana" }],
      })
    expect(
      await call("/clean/save", { letters: store.letters(""), days: 1, items })
    ).toMatchObject({ status: 409, body: { code: "clean_full" } })
  }, 30_000)

  it("says nothing of what went wrong inside", async () => {
    state = {
      ...state,
      clean: {
        ...store,
        letters: () => {
          throw new Error("disk I/O error near Dana")
        },
      },
    }
    expect(await call("/clean/find", { text: TEXT })).toMatchObject({
      status: 503,
      body: {
        code: "unavailable",
        message: "saved texts can't be read right now",
      },
    })
  })

  it("still lists, deletes and restores the open text while the keychain is locked", async () => {
    await call("/clean/save", { letters: "WXV", days: 1, items })
    store.close()
    const locked = new InMemoryVault()
    locked.get = () => Promise.reject(new KeychainLockedError())
    store = openCleanStore({
      path: join(dir, CLEAN_DB_FILE),
      vault: locked,
      now: () => START,
    })
    state = { ...state, clean: store }
    expect(await call("/clean/saved")).toMatchObject({
      status: 200,
      body: { shares: [{ letters: "WXV", count: 0, preview: [] }] },
    })
    const answer = { text: "Hi [Person KBN1]" }
    expect((await call("/clean/restore", answer)).status).toBe(503)
    const open = { letters: "KBN", items, shared: "[Person KBN1]" }
    expect((await restored({ ...answer, open })).pieces.at(-1)).toMatchObject({
      text: "Dana",
    })
    expect((await call("/clean/delete", { letters: "WXV" })).body).toEqual({
      shares: [],
    })
  })

  it("answers 503 without a vault", async () => {
    state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN }
    expect((await call("/clean/saved")).status).toBe(503)
  })
})
