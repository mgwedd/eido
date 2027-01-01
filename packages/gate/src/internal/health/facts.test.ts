import { mkdtempSync, rmSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sourceOf, validateSetupFacts } from "@eido/schemas"
import type { Fact } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { registerApnsToken } from "../apns-tokens"
import { append } from "../audit"
import {
  CLEAN_DB_FILE,
  CLEAN_KEY,
  MAX_SAVED,
  openCleanStore,
} from "../clean/store"
import type { CleanStore } from "../clean/store"
import {
  attachControlCheckpoint,
  controlTransaction,
  MemoryControlStore,
} from "../control-checkpoint"
import type { ControlCheckpoint } from "../control-checkpoint"
import { openControlDb } from "../control-db"
import { SIMPLEFIN_KEY } from "../connector-secrets"
import { vaultKey } from "../google-connect"
import { APNS_KEY } from "../push-apns"
import { storeNarrowing } from "../narrowing"
import { recordProbe, recordReceipts } from "../push-reliability"
import { issueRecoveryKey, startRecovery } from "../recovery"
import { rentNote } from "../routines/routine-gate.test-support"
import { ROUTINES_TARGET } from "../routines/table"
import { manifest, MAIL_OPS, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import type { Vault, VaultKey } from "../vault/vault"
import {
  openStandIns,
  STAND_INS_DB_FILE,
  STAND_INS_KEY,
} from "../stand-ins/store"
import type { StandIns } from "../stand-ins/store"
import { healthFacts } from "./facts"
import type { HealthSources } from "./facts"
import { checkedChain, createSeen } from "./seen"
import { createStored } from "./stored"

const NOW = new Date(2027, 2, 1, 12)
const ALERT_KEY: VaultKey = {
  connector: "web-push",
  kind: "api_key",
  client: "write",
}

let s: Setup
let vault: InMemoryVault
let logged: [string, unknown][]
beforeEach(() => {
  s = setup([manifest("gmail", MAIL_OPS)])
  vault = new InMemoryVault()
  logged = []
})
afterEach(() => {
  s.cleanup()
})

type More = Partial<Omit<HealthSources, "configured">> & {
  configured?: Partial<HealthSources["configured"]>
}

/** An install with nothing turned on, over the test's database and vault. */
const sources = ({ configured, ...more }: More = {}): HealthSources => ({
  db: s.db,
  seen: createSeen(),
  stored: createStored(more.vault ?? vault, () => NOW.getTime()),
  vault,
  clean: { count: () => 0 },
  standIns: { holds: () => false },
  core: { read: () => "waiting" },
  reviewed: () => undefined,
  configured: {
    gmail: { read: false, write: false },
    drive: false,
    simplefin: false,
    fileHelper: false,
    passCommands: {},
    alertKey: undefined,
    apns: false,
    checksSending: false,
    assistant: false,
    headroom: false,
    ...configured,
  },
  log: (event, fields) => logged.push([event, fields]),
  now: () => NOW,
  ...more,
})

async function read(more: More = {}): Promise<Record<string, string>> {
  const facts = await healthFacts(sources(more))
  expect(validateSetupFacts({ facts }).ok).toBe(true)
  return codes(facts)
}

const codes = (facts: readonly Fact[]) =>
  Object.fromEntries(
    facts.map(({ check, code, detail }) => [
      check,
      detail === undefined ? code : `${code} (${detail})`,
    ])
  )

const locked: Vault = {
  get: () => Promise.reject(new Error("locked")),
  set: () => Promise.resolve(),
  delete: () => Promise.resolve(),
}

const enrol = (id: string, kind: "passkey" | "device" = "passkey") =>
  s.db
    .prepare(
      "INSERT INTO credentials (credential_id, public_key, sign_count, created_at, revoked_at, kind) VALUES (?, 'k', 0, ?, NULL, ?)"
    )
    .run(id, NOW.toISOString(), kind)

describe("healthFacts", () => {
  it("answers for a fresh install, with only checks that are the gate's", async () => {
    const facts = await healthFacts(sources())
    expect(codes(facts)).toMatchObject({
      "gmail.connection": "healthy",
      "gmail.client": "off",
      "google-drive.client": "off",
      "simplefin.setting": "off",
      "password-managers.command": "off",
      "alerts.sender": "off",
      "iphone.app": "off",
      "passkeys.count": "none",
      "activity.chain": "not-checked",
      "claude.link": "off",
      "access.defaults": "nobody",
      "ai-companies.rules": "off",
      "files.folders": "none",
      "messages.conversations": "off",
      "inbox.mailbox": "off",
      "inbox.batch": "none",
    })
    expect(facts.filter(({ check }) => sourceOf(check) !== "gate")).toEqual([])
    expect(new Set(facts.map(({ check }) => check)).size).toBe(facts.length)
    expect(logged).toEqual([])
  })

  it("passes core's facts on, and says when core has gone quiet", async () => {
    expect(await read()).not.toHaveProperty("search.index")
    expect(
      await read({
        core: { read: () => [{ check: "gmail.sync", code: "failing" }] },
      })
    ).toMatchObject({ "gmail.sync": "failing" })
    expect(await read({ core: { read: () => "silent" } })).toMatchObject({
      "search.index": "not-reporting",
    })
  })

  it("leaves out an area that cannot be read, says so in the log, and answers for the rest", async () => {
    s.db.exec("DROP TABLE recovery_keys")
    const facts = await read()
    expect(facts).not.toHaveProperty("passkeys.count")
    expect(facts).toHaveProperty("activity.chain")
    expect(logged).toEqual([
      ["health_facts_failed", expect.objectContaining({ area: "passkeys" })],
    ])
  })
})

describe("Google's sign-ins", () => {
  const both = { gmail: { read: true, write: true } }
  const hold = (target: "gmail" | "gmail-read") =>
    vault.set(vaultKey(target, "refresh_token"), "a-refresh-token")

  it("tells which of the two is missing", async () => {
    const signIn = async () =>
      (await read({ configured: both }))["gmail.sign-in"]
    expect(await signIn()).toBe("none")
    await hold("gmail-read")
    expect(await signIn()).toBe("no-writing")
    await hold("gmail")
    expect(await signIn()).toBe("both")
    await vault.delete(vaultKey("gmail-read", "refresh_token"))
    expect(await signIn()).toBe("no-reading")
  })

  it("does not call a sign-in missing while the vault is locked", async () => {
    const facts = await read({ configured: both, vault: locked })
    expect(facts["gmail.client"]).toBe("set")
    expect(facts).not.toHaveProperty("gmail.sign-in")
  })

  it("says that Google ends a sign-in within a week, once Google said how long it lasts", async () => {
    const seen = createSeen()
    expect(await read({ seen })).not.toHaveProperty("gmail.sign-in-lasts")
    seen.googleEnds.set("gmail:read", false)
    seen.googleEnds.set("drive:read", false)
    expect(await read({ seen })).toMatchObject({
      "gmail.sign-in-lasts": "lasts",
      "google-drive.sign-in-lasts": "lasts",
    })
    seen.googleEnds.set("gmail:write", true)
    seen.googleEnds.set("drive:read", true)
    expect(await read({ seen })).toMatchObject({
      "gmail.sign-in-lasts": "one-week",
      "google-drive.sign-in-lasts": "one-week",
    })
  })

  it("says that SimpleFIN's token is there while the setting is not", async () => {
    await vault.set(SIMPLEFIN_KEY, "https://user:pass@bank.example.invalid")
    expect(await read()).toMatchObject({ "simplefin.setting": "token-only" })
    expect(await read({ configured: { simplefin: true } })).toMatchObject({
      "simplefin.setting": "on",
    })
  })
})

describe("passkeys and the activity log", () => {
  it("counts the passkeys that work, and asks for a recovery key only after the first", async () => {
    expect(await read()).not.toHaveProperty("passkeys.recovery")
    enrol("one")
    expect(await read()).toMatchObject({
      "passkeys.count": "one",
      "passkeys.recovery": "none",
    })
    enrol("two", "device")
    issueRecoveryKey(s.db, () => NOW)
    expect(await read()).toMatchObject({
      "passkeys.count": "several",
      "passkeys.recovery": "ready",
    })
    s.db.prepare("UPDATE credentials SET revoked_at = 'x'").run()
    expect(await read()).toMatchObject({ "passkeys.count": "none" })
  })

  it("says that a recovery was started, and the day it is ready", async () => {
    enrol("one")
    startRecovery(
      s.db,
      issueRecoveryKey(s.db, () => NOW),
      () => NOW
    )
    expect((await read())["passkeys.recovery"]).toBe(
      "started (Tuesday, March 2)"
    )
  })

  it("remembers whether the log was whole when it was last read", async () => {
    const seen = createSeen()
    append(s.db, {
      actor: "owner",
      action: "setup.repair",
      target: "a",
      detailHash: "0".repeat(64),
    })
    checkedChain(s.db, seen)
    expect(await read({ seen })).toMatchObject({ "activity.chain": "whole" })
    s.db.exec("DROP TRIGGER IF EXISTS audit_log_no_update")
    s.db.prepare("UPDATE audit_log SET target = 'b' WHERE seq = 1").run()
    checkedChain(s.db, seen)
    expect(await read({ seen })).toMatchObject({ "activity.chain": "broken" })
  })
})

describe("alerts", () => {
  const TOKEN = "a1".repeat(32)
  const on = { alertKey: ALERT_KEY, apns: true }

  it("needs a key, and a device that takes them", async () => {
    expect(await read({ configured: on })).toMatchObject({
      "alerts.sender": "no-key",
      "alerts.devices": "none",
      "iphone.app": "off",
      "iphone.alerts": "off",
    })
    await vault.set(ALERT_KEY, "a-key")
    await vault.set(APNS_KEY, "a-key")
    enrol("phone", "device")
    expect(await read({ configured: on })).toMatchObject({
      "alerts.sender": "set",
      "iphone.app": "enrolled",
      "iphone.alerts": "no-device",
    })
    registerApnsToken(s.db, "phone", TOKEN)
    const facts = await healthFacts(sources({ configured: on }))
    expect(codes(facts)).toMatchObject({
      "alerts.devices": "on (1 device)",
      "iphone.alerts": "on",
    })
    expect(JSON.stringify(facts)).not.toContain(TOKEN)
  })

  it("does not call a key missing while the vault is locked", async () => {
    enrol("phone", "device")
    const facts = await read({ configured: on, vault: locked })
    expect(facts).not.toHaveProperty("alerts.sender")
    expect(facts["iphone.alerts"]).toBe("no-device")
  })

  it("says when the native app's key is missing or Apple refuses it", async () => {
    enrol("phone", "device")
    registerApnsToken(s.db, "phone", TOKEN)
    expect(await read({ configured: on })).toMatchObject({
      "iphone.alerts": "no-key",
    })
    await vault.set(APNS_KEY, "a-key")
    const seen = { ...createSeen(), apnsKey: false }
    expect(await read({ configured: on, seen })).toMatchObject({
      "iphone.alerts": "refused",
    })
  })

  it.each([
    ["later", "retrying"],
    ["nobody", "failing"],
    ["taken", "ok"],
  ] as const)("says what the last alert came to: %s", async (alert, code) => {
    const seen = { ...createSeen(), alert }
    expect(await read({ configured: on, seen })).toMatchObject({
      "alerts.delivery": code,
    })
  })

  it("says when alerts reach the phone too late or not at all", async () => {
    s.db.exec("PRAGMA foreign_keys = OFF")
    s.db
      .prepare(
        "INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at, approval_id) VALUES ('sub', 'https://push.example.invalid', 'k', 'a', 'x', 'none')"
      )
      .run()
    const at = NOW.getTime()
    for (let n = 0; n < 20; n++)
      recordProbe(s.db, {
        id: `probe-${String(n)}`,
        subscriptionId: "sub",
        sentAt: at + n,
        outcome: "sent",
        status: 201,
      })
    recordReceipts(s.db, { deviceNow: at, receipts: [] }, at + 3_600_000)
    expect(await read({ configured: on })).toMatchObject({
      "alerts.delivery": "unreliable",
    })
  })
})

describe("the text cleaner's way back", () => {
  let dir: string
  let store: CleanStore
  let time: number
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-clean-health-"))
    time = NOW.getTime()
    store = openCleanStore({
      path: join(dir, CLEAN_DB_FILE),
      vault,
      now: () => new Date(time),
    })
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true })
  })
  const saved = async (more: More = {}) =>
    (await read({ clean: store, ...more }))["clean.saved"]
  const keep = (days: 1 | 7) =>
    store.save({
      letters: store.letters("about a boat"),
      days,
      items: [{ n: 1, type: "Person", value: "Dana Whitlock" }],
    })

  it("is ready before anything was saved, and looking makes no key", async () => {
    expect(await saved()).toBe("ready")
    expect(await vault.get(CLEAN_KEY)).toBeUndefined()
    await keep(7)
    expect(await saved()).toBe("ready")
  })

  it("says that a locked keychain, a lost key or a file that does not open stops it", async () => {
    await keep(1)
    expect(await saved({ vault: locked })).toBe("locked")
    expect(await saved({ clean: undefined })).toBe("not-readable")
    await vault.delete(CLEAN_KEY)
    expect(await saved()).toBe("no-key")
    // Once they have run out, a new key can be made.
    time += 25 * 60 * 60_000
    expect(await saved()).toBe("ready")
  })

  it("is off without a vault, and says when no more fit", async () => {
    expect(await saved({ vault: undefined })).toBe("off")
    await vault.set(CLEAN_KEY, "0".repeat(64))
    expect(await saved({ clean: { count: () => MAX_SAVED - 1 } })).toBe("ready")
    expect(await saved({ clean: { count: () => MAX_SAVED } })).toBe("full")
  })
})

describe("the list of hidden people", () => {
  let dir: string
  let list: StandIns
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-stand-ins-health-"))
    list = openStandIns({ path: join(dir, STAND_INS_DB_FILE), vault })
  })
  afterEach(() => {
    list.close()
    rmSync(dir, { recursive: true })
  })
  const health = async (more: More = {}) =>
    (await read({ standIns: list, ...more }))["stand-ins.list"]

  it("is ready while nobody is on it, and looking makes no key", async () => {
    expect(await health()).toBe("ready")
    expect(await vault.get(STAND_INS_KEY)).toBeUndefined()
  })

  it("says that a locked keychain, a lost key or a file that does not open stops it, and names nobody", async () => {
    const reader = await list.reader("remote")
    reader.give({ address: "dana@example.invalid", name: "Dana Whitlock" })
    expect(await health()).toBe("ready")
    expect(await health({ vault: locked })).toBe("locked")
    expect(await health({ standIns: undefined })).toBe("not-readable")
    await vault.delete(STAND_INS_KEY)
    const facts = await healthFacts(sources({ standIns: list }))
    expect(codes(facts)["stand-ins.list"]).toBe("no-key")
    expect(JSON.stringify([facts, logged])).not.toMatch(/dana|whitlock/i)
    // Starting over leaves nobody to lose, so a new key can be made.
    list.reset(() => {})
    expect(await health()).toBe("ready")
  })

  it("is off without a vault", async () => {
    expect(await health({ vault: undefined })).toBe("off")
  })
})

describe("the saved routines", () => {
  const save = () => {
    const row = {
      routine: rentNote({ name: "Rent for Dana" }),
      since: NOW.toISOString(),
      endsSince: NOW.toISOString(),
    }
    controlTransaction(s.db, "narrowing", () => {
      storeNarrowing(s.db, ROUTINES_TARGET, { routines: [row] })
    })
  }

  it("says whether the list can be read, and no name or sentence in it", async () => {
    expect((await read())["routines.list"]).toBe("ready")
    save()
    const saved = await healthFacts(sources())
    expect(codes(saved)["routines.list"]).toBe("ready")
    expect(JSON.stringify([saved, logged])).not.toMatch(/rent|dana/i)
    s.db.exec("UPDATE control_narrowed SET payload_json = 'not json'")
    const facts = await healthFacts(sources())
    expect(codes(facts)["routines.list"]).toBe("unverified")
    expect(JSON.stringify([facts, logged])).not.toMatch(/rent|dana/i)
  })
})

describe("while the checkpoint is denied", () => {
  let dir: string
  let guards: ControlCheckpoint[]
  let handles: DatabaseSync[]
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "eido-health-"))
    guards = []
    handles = []
  })
  afterEach(() => {
    for (const guard of guards) guard.close()
    for (const db of handles) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const start = (store: MemoryControlStore) => {
    const db = openControlDb(join(dir, "eido-control.db"))
    handles.push(db)
    guards.push(attachControlCheckpoint(db, { store }))
    return db
  }

  it("still answers: why, and all that no signature has to vouch for", async () => {
    const store = new MemoryControlStore()
    store.locked = true
    const facts = await read({ db: start(store) })
    expect(facts).toMatchObject({
      "vault.checkpoint": "keychain-locked",
      "activity.chain": "not-checked",
      "passkeys.count": "none",
    })
    for (const check of [
      "files.folders",
      "messages.conversations",
      "proton-drive.folders",
      "proton-pass.keys",
      "ai-companies.rules",
    ])
      expect(facts).not.toHaveProperty(check)
    // A denied checkpoint is a fact of its own, not a failure to log for every area.
    expect(logged).toEqual([])
  })

  it("says that it is verified once it is", async () => {
    expect(await read({ db: start(new MemoryControlStore()) })).toMatchObject({
      "vault.checkpoint": "verified",
      "files.folders": "none",
    })
  })
})
