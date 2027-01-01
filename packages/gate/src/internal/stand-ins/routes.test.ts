import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  gateAuditActionLabel,
  validateGateLoginOptions,
  validateGateStandIns,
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
import { openStandIns, STAND_INS_DB_FILE } from "./store"
import type { StandIns } from "./store"

const HOST = "gate.example.invalid"
const START = new Date("2026-12-24T15:00:00.000Z")
const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }

let s: Setup
let dir: string
let table: StandIns
let state: PhoneState
let handler: Handler
let cookie: string

const call = (
  path: string,
  body: unknown,
  options: { cookie?: string; raw?: string; oversize?: boolean } = {}
): Promise<Reply> => {
  const request: GateRequest = {
    method: "POST",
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
  dir = mkdtempSync(join(tmpdir(), "eido-stand-ins-"))
  table = openStandIns({
    path: join(dir, STAND_INS_DB_FILE),
    vault: new InMemoryVault(),
  })
  state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN, standIns: table }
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
  table.close()
  rmSync(dir, { recursive: true })
  s.cleanup()
})

async function answered(path: string, body: unknown) {
  const reply = await call(path, body)
  const checked = validateGateStandIns(reply.body)
  if (reply.status !== 200 || !checked.ok)
    throw new Error(`${String(reply.status)} is no list`)
  return checked.value
}
const resets = () =>
  auditRows(s.db).filter((row) => row["action"] === "stand_ins.reset")

describe("who reaches the stand-ins", () => {
  const paths = PHONE_ROUTES.map((route) => route.path).filter((path) =>
    path.startsWith("/stand-ins")
  )

  it("invariant: nobody without the owner's session, and starting over then does nothing", async () => {
    const dana = (await table.reader("claude")).give(DANA)
    expect(paths).toEqual(["/stand-ins/find", "/stand-ins/reset"])
    for (const path of paths) {
      const reply = await call(path, {}, { cookie: "eido_gate_session=nobody" })
      expect(reply.status).toBe(401)
      expect(JSON.stringify(reply.body)).not.toContain("Whitlock")
    }
    expect((await table.list()).people[0]?.standIn).toBe(dana)
  })

  it("refuses what is not a search", async () => {
    const find = "/stand-ins/find"
    expect((await call(find, { find: "" })).status).toBe(400)
    expect((await call(find, { who: "Dana" })).status).toBe(400)
    expect((await call(find, {}, { raw: "{" })).status).toBe(400)
    expect((await call(find, {}, { oversize: true })).status).toBe(413)
  })
})

describe("the owner's side of the stand-ins", () => {
  it("lists who is hidden and finds one by their stand-in", async () => {
    const claude = await table.reader("claude")
    const dana = claude.give(DANA)
    const marina = claude.give({ name: "Blue Heron Marina" })
    const both = [
      { party: "claude", standIn: marina, name: "Blue Heron Marina" },
      { party: "claude", standIn: dana, ...DANA },
    ]
    expect(await answered("/stand-ins/find", {})).toEqual({
      readable: true,
      people: both,
      more: false,
    })
    expect(await answered("/stand-ins/find", { find: dana })).toMatchObject({
      people: [both[1]],
    })
  })

  it("starts over, with one audit row that names nobody", async () => {
    const claude = await table.reader("claude")
    const dana = claude.give(DANA)
    expect(await answered("/stand-ins/reset", {})).toEqual({
      readable: true,
      people: [],
      more: false,
    })
    expect(claude.give(DANA)).not.toBe(dana)
    const [row, ...more] = resets()
    expect(more).toEqual([])
    expect(row).toMatchObject({ actor: "approver", target: "stand-ins" })
    expect(gateAuditActionLabel("stand_ins.reset")).toBe(
      "You gave the people hidden from readers new stand-ins"
    )
  })

  it("invariant: no audit row or control database row holds a person or a stand-in", async () => {
    const claude = await table.reader("claude")
    const dana = claude.give(DANA)
    await answered("/stand-ins/find", { find: "Whitlock" })
    await answered("/stand-ins/reset", {})
    const held = JSON.stringify(
      s.db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map(({ name }) =>
          s.db.prepare(`SELECT * FROM "${String(name)}"`).all()
        )
    )
    expect(held).toContain("stand_ins.reset")
    for (const word of [dana, dana.slice(8, -1), "Whitlock", DANA.address])
      expect(held).not.toContain(word)
  })

  it("writes no row when there was nothing to start over", async () => {
    await answered("/stand-ins/reset", {})
    expect(resets()).toEqual([])
  })
})

describe("when it can't", () => {
  it("says that it can't be read while the keychain is locked, and still starts over", async () => {
    ;(await table.reader("claude")).give(DANA)
    table.close()
    const locked = new InMemoryVault()
    locked.get = () => Promise.reject(new KeychainLockedError())
    table = openStandIns({ path: join(dir, STAND_INS_DB_FILE), vault: locked })
    state = { ...state, standIns: table }
    const closed = { readable: false, people: [], more: false }
    expect(await answered("/stand-ins/find", {})).toEqual(closed)
    expect(await answered("/stand-ins/reset", {})).toEqual(closed)
    expect(resets()).toHaveLength(1)
  })

  it("invariant: never starts over without a row, and never says that it failed when it did not", async () => {
    const claude = await table.reader("claude")
    const dana = claude.give(DANA)
    s.db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'full'); END"
    )
    expect((await call("/stand-ins/reset", {})).status).toBe(503)
    expect(claude.give(DANA)).toBe(dana)
    s.db.exec("DROP TRIGGER full")
    state = {
      ...state,
      standIns: { ...table, list: () => Promise.reject(new Error("disk")) },
    }
    expect(await answered("/stand-ins/reset", {})).toMatchObject({
      readable: false,
      people: [],
    })
    expect(claude.give(DANA)).not.toBe(dana)
    expect(resets()).toHaveLength(1)
  })

  it("answers 503 without a table, and with nothing of what went wrong inside", async () => {
    const unavailable = {
      status: 503,
      body: {
        code: "unavailable",
        message: "the hidden people can't be read now",
      },
    }
    state = {
      ...state,
      standIns: {
        ...table,
        list: () => Promise.reject(new Error("disk error near Dana")),
      },
    }
    expect(await call("/stand-ins/find", {})).toMatchObject(unavailable)
    state = { db: s.db, policy: s.policy, webAuthn: WEBAUTHN }
    expect(await call("/stand-ins/find", {})).toMatchObject(unavailable)
    expect(await call("/stand-ins/reset", {})).toMatchObject(unavailable)
  })
})
